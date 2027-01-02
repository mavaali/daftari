#!/usr/bin/env node
// Build a cross-platform, multi-runtime daftari MCPB.
//
// Claude Desktop runs MCP servers inside its own Electron, whose native ABI
// changes with each major version. Every native module in the bundle therefore
// has to be independent of the ABI:
//
//   better-sqlite3 13 uses Node-API: one binary per platform. npm ci installs
//   version 12 for the npm package, so step 3 swaps it (see mcpb-native.mjs).
//
//   sharp resolves its native addon via @img/sharp-<platform>-<arch>
//   packages (NAPI-based, ABI-stable across Node + Electron versions).
//   One binary per platform covers everything. No loader patch needed.
//
//   onnxruntime-node already bundles all platforms; also NAPI, ABI-stable.
//
//   sqlite-vec is a loadable SQLite extension (.dll/.dylib), not a Node
//   addon — not ABI-bound at all. One binary per platform covers
//   everything.
//
// Idempotent: safe to re-run.
//
// The script mutates node_modules into artifact shape (devDependencies pruned,
// better-sqlite3 swapped for 13, foreign-platform binaries staged) and
// restores it on the way out, on success or failure alike. Leaving the tree
// packed meant a later `npm install` or `npm audit fix` would silently break
// every SQLite-backed test — see restoreDevTree.

import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundledSqlite, checkNativeFiles, nativeVersions } from './mcpb-native.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(SCRIPT_DIR);
process.chdir(ROOT);

const {
	sharpMac: SHARP_DARWIN_VERSION,
	sharpWindows: SHARP_WIN32_VERSION,
	vecWindows: SQLITE_VEC_VERSION,
} = nativeVersions(JSON.parse(readFileSync('package-lock.json', 'utf8')).packages);

const SQLITE_DIR = 'node_modules/better-sqlite3';
const sqlitePrebuilds = bundledSqlite.prebuilds.map((f) => `prebuilds/${f}`);

const SHARP_WIN32_DIR = 'node_modules/@img/sharp-win32-x64';
const SQLITE_VEC_WIN32_DIR = 'node_modules/sqlite-vec-windows-x64';

function run(cmd, opts = {}) {
	console.log(`$ ${cmd}`);
	execSync(cmd, { stdio: 'inherit', ...opts });
}

function section(msg) {
	console.log(`\n=== ${msg} ===`);
}

// Put node_modules back the way a developer needs it.
//
// Packing deliberately leaves the tree in a shape that is correct for the
// ARTIFACT and broken for local work:
//
//   - `npm prune --omit=dev` removes typescript, vitest, and biome, so
//     `npm run build`, `npm test`, and `npm run lint` all stop working.
//   - better-sqlite3 is version 13, not the locked 12, so local tests would
//     run against a version the npm package does not ship.
//
// Set DAFTARI_PACK_NO_RESTORE=1 when iterating on this script and you want the
// packed tree preserved for inspection.
function restoreDevTree() {
	if (process.env.DAFTARI_PACK_NO_RESTORE === '1') {
		console.log(
			'\n=== Skipping dev-tree restore (DAFTARI_PACK_NO_RESTORE=1) ===\n' +
				'node_modules is in PACK state: devDependencies pruned and\n' +
				'better-sqlite3 swapped for 13. Run `npm ci` to restore the dev tree.',
		);
		return;
	}
	section('Restore dev tree');
	// A clean install also drops every foreign binary and restores better-sqlite3.
	run('npm ci');
	console.log('node_modules restored: devDependencies and locked better-sqlite3 back.');
}

// 1. Host sanity check. Pack runs on darwin-arm64 by convention — every
//    install/build/curl/tar path here is POSIX. To support a different host,
//    extend this script.
section('Verify host platform');
if (process.platform !== 'darwin' || process.arch !== 'arm64') {
	throw new Error(
		`pack-mcpb.mjs must run on darwin-arm64 (current: ${process.platform}-${process.arch})`,
	);
}

// 2. Start clean, dropping any swapped or foreign binaries left by a
//    previous run.
section('Install + build');
run('npm ci');
run('npm run build');

// Everything from here on mutates node_modules into a shape that is correct
// for the ARTIFACT and wrong for local development: devDependencies pruned,
// better-sqlite3 swapped, foreign-platform packages curled in. The
// finally block puts the tree back — see restoreDevTree for why that matters.
try {
	// 2a. Drop devDependencies (typescript, vitest, vite, tsx, biome, etc.) and
	//     their transitives from node_modules — they have no role at runtime
	//     and shipping them bloats the .mcpb by ~75 MB and ~thousands of files.
	//     The artifact size matters: large extension uninstalls hit ENOTEMPTY
	//     races on Windows during Claude Desktop upgrades.
	//
	//     Order matters: prune BEFORE we extract the win32 tarballs below,
	//     because npm prune removes packages it doesn't recognise as part of
	//     the dep tree — and those tarballs aren't installed via npm, they're
	//     curled in. If we pruned after, they'd be deleted.
	section('Prune devDependencies');
	run('npm prune --omit=dev --no-save');

	// 3. Swap better-sqlite3 12 for the Node-API build, keeping only its
	//    runtime files and the two platforms the bundle supports.
	section(`Swap in better-sqlite3 ${bundledSqlite.version}`);
	const tmp = mkdtempSync(join(tmpdir(), 'bsq-'));
	try {
		const [packed] = JSON.parse(
			execSync(
				`npm pack better-sqlite3@${bundledSqlite.version} --json --pack-destination ${tmp}`,
				{ encoding: 'utf8' },
			),
		);
		if (packed.integrity !== bundledSqlite.integrity) {
			throw new Error(`better-sqlite3 integrity mismatch: ${packed.integrity}`);
		}
		rmSync(SQLITE_DIR, { recursive: true, force: true });
		mkdirSync(SQLITE_DIR, { recursive: true });
		const files = ['package.json', 'LICENSE', 'lib', ...sqlitePrebuilds];
		run(
			`tar -xzf ${join(tmp, packed.filename)} --strip-components=1 -C ${SQLITE_DIR} ${files.map((f) => `package/${f}`).join(' ')}`,
		);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}

	// 4. Install @img/sharp-win32-x64 alongside the host's darwin-arm64 sharp.
	//    Sharp resolves via require('@img/sharp-<platform>-<arch>/sharp.node'),
	//    so as long as the package directory exists with the .node and DLLs,
	//    sharp picks it on Windows. NAPI -> ABI-stable; one set covers Node 22,
	//    Node 24, and every Electron. The Windows tarball bundles its own
	//    libvips DLLs (no separate @img/sharp-libvips-win32-x64 needed at
	//    runtime).
	section('Install @img/sharp-win32-x64');
	const sharpNode = join(SHARP_WIN32_DIR, 'lib', `sharp-win32-x64-${SHARP_WIN32_VERSION}.node`);
	if (existsSync(sharpNode)) {
		console.log('Already installed.');
	} else {
		mkdirSync(SHARP_WIN32_DIR, { recursive: true });
		const tarball = execSync(
			`npm view @img/sharp-win32-x64@${SHARP_WIN32_VERSION} dist.tarball`,
			{ encoding: 'utf8' },
		).trim();
		console.log(`Downloading ${tarball}`);
		run(`curl -sSfL ${tarball} | tar -xz --strip-components=1 -C ${SHARP_WIN32_DIR}`, {
			shell: '/bin/bash',
		});
	}

	// 5. Install sqlite-vec-windows-x64 alongside the host's sqlite-vec-darwin-arm64.
	//    sqlite-vec resolves via `import.meta.resolve('sqlite-vec-windows-x64/vec0.dll')`
	//    (its own loader, see node_modules/sqlite-vec/index.mjs). SQLite
	//    extensions are not Node addons / not ABI-bound — one binary per
	//    platform covers all Node and Electron versions.
	section('Install sqlite-vec-windows-x64');
	const sqliteVecDll = join(SQLITE_VEC_WIN32_DIR, 'vec0.dll');
	if (existsSync(sqliteVecDll)) {
		console.log('Already installed.');
	} else {
		mkdirSync(SQLITE_VEC_WIN32_DIR, { recursive: true });
		const tarball = execSync(
			`npm view sqlite-vec-windows-x64@${SQLITE_VEC_VERSION} dist.tarball`,
			{ encoding: 'utf8' },
		).trim();
		console.log(`Downloading ${tarball}`);
		run(`curl -sSfL ${tarball} | tar -xz --strip-components=1 -C ${SQLITE_VEC_WIN32_DIR}`, {
			shell: '/bin/bash',
		});
	}

	checkNativeFiles(
		[...sqlitePrebuilds.map((f) => join(SQLITE_DIR, f)), sharpNode, sqliteVecDll],
		SHARP_DARWIN_VERSION,
	);

	section('Validate manifest');
	run('npx --yes @anthropic-ai/mcpb validate manifest.json');

	const manifest = JSON.parse(readFileSync('manifest.json', 'utf8'));
	const outFile = `daftari-${manifest.version}.mcpb`;
	section(`Pack -> ${outFile}`);
	run(`npx --yes @anthropic-ai/mcpb pack . ${outFile}`);

	section('Smoke test the packed bundle');
	run(`node scripts/smoke-mcpb.mjs ${outFile}`);

	console.log(`\nDone. Artifact: ${outFile}`);
} finally {
	restoreDevTree();
}

