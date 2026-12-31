// Unpack a finished .mcpb and run a real search with it, under this Node and
// under the Electron that Claude Desktop ships. Starting the server is not
// enough: a bundle with no usable SQLite binary starts, then fails every search.
//
// Uses no packages: packing prunes devDependencies, including the MCP client.
//
//   node scripts/smoke-mcpb.mjs daftari-X.Y.Z.mcpb
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

// Claude Desktop 20.x. Raise it when Desktop moves to a newer major version.
const ELECTRON_VERSION = '45.8.2';

const NOTE = `---
title: Smoke test
domain: accumulation
collection: notes
status: canonical
confidence: high
created: 2026-01-01
updated: 2026-01-01
updated_by: smoke
provenance: direct
sources: []
tags: []
---

The cobalt heron nests on the breakwater.
`;

// Without a role that can read, every search is empty and nothing is tested.
const CONFIG = `roles:
  reader:
    read: ["*"]
    write: []
`;

function installElectron(dir) {
	mkdirSync(dir);
	writeFileSync(join(dir, 'package.json'), '{"private":true}');
	const opts = { cwd: dir, stdio: 'inherit' };
	execFileSync('npm', ['install', '--ignore-scripts', `electron@${ELECTRON_VERSION}`], opts);
	execFileSync(process.execPath, ['node_modules/electron/install.js'], opts);
	return join(dir, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
}

async function searchWith(command, bundle, vault) {
	mkdirSync(join(vault, 'notes'), { recursive: true });
	writeFileSync(join(vault, 'notes/heron.md'), NOTE);
	mkdirSync(join(vault, '.daftari'));
	writeFileSync(join(vault, '.daftari/config.yaml'), CONFIG);
	const server = spawn(
		command,
		[join(bundle, 'dist/index.js'), '--vault', vault, '--user', 'smoke', '--role', 'reader'],
		{ env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'inherit'] },
	);
	const send = (message) =>
		server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
	const search = (id) =>
		send({
			id,
			method: 'tools/call',
			params: { name: 'vault_search', arguments: { query: 'cobalt heron breakwater' } },
		});
	let last = 'no response';
	// Ends the read loop below if the server hangs.
	const timer = setTimeout(() => server.kill(), 90_000);
	server.on('error', (e) => {
		last = e.message;
	});
	// A server that dies early is reported through `last`, not as a write error.
	server.stdin.on('error', () => {});
	try {
		send({
			id: 0,
			method: 'initialize',
			params: {
				protocolVersion: '2025-06-18',
				capabilities: {},
				clientInfo: { name: 'mcpb-smoke', version: '0.0.0' },
			},
		});
		for await (const line of createInterface({ input: server.stdout })) {
			const message = JSON.parse(line);
			if (message.id === undefined) continue;
			if (message.id === 0) {
				send({ method: 'notifications/initialized' });
			} else {
				last = JSON.stringify(message.result ?? message.error);
				if (!message.result?.isError && last.includes('notes/heron.md')) return;
				// The index builds in the background, so ask again until it is ready.
				if (message.id >= 60) break;
				await new Promise((done) => setTimeout(done, 1000));
			}
			search(message.id + 1);
		}
	} finally {
		clearTimeout(timer);
		server.kill();
	}
	throw new Error(`Bundle search failed under ${command}: ${last}`);
}

const root = mkdtempSync(join(tmpdir(), 'mcpb-smoke-'));
try {
	const bundle = join(root, 'bundle');
	execFileSync('unzip', ['-q', resolve(process.argv[2]), '-d', bundle]);
	await searchWith(process.execPath, bundle, join(root, 'vault-node'));
	console.log(`Search works under Node ${process.version}`);
	const electron = installElectron(join(root, 'electron'));
	await searchWith(electron, bundle, join(root, 'vault-electron'));
	console.log(`Search works under Electron ${ELECTRON_VERSION}`);
} finally {
	rmSync(root, { recursive: true, force: true });
}
