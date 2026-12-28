import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Resolve both host and foreign binaries from the same lockfile as npm ci.
// The macOS install alone does not contain the optional Windows packages.
export function nativeVersions(packages) {
	const version = (name) => {
		const value = packages['node_modules/' + name]?.version;
		if (typeof value !== 'string' || !/^\d+\.\d+\.\d+$/.test(value)) {
			throw new Error('Missing or invalid locked version for ' + name);
		}
		return value;
	};
	const optionalVersion = (owner, name) => {
		const locked = version(name);
		const expected = packages['node_modules/' + owner]?.optionalDependencies?.[name];
		if (locked !== expected) {
			throw new Error(name + ' ' + locked + ' does not match ' + owner + ' requirement ' + expected);
		}
		return locked;
	};
	return {
		sqlite: version('better-sqlite3'),
		sharpMac: optionalVersion('sharp', '@img/sharp-darwin-arm64'),
		sharpWindows: optionalVersion('sharp', '@img/sharp-win32-x64'),
		vecWindows: optionalVersion('sqlite-vec', 'sqlite-vec-windows-x64'),
	};
}

// process.versions.modules for Node 22/24 and Electron 39/40/41/42.
// Both desktop targets need the same set of native ABIs.
const runtimes = [
	{ runtime: 'node', abi: '127' },
	{ runtime: 'node', abi: '137' },
	{ runtime: 'electron', abi: '140' },
	{ runtime: 'electron', abi: '143' },
	{ runtime: 'electron', abi: '145' },
	{ runtime: 'electron', abi: '146' },
];

export const nativeTargets = runtimes.flatMap((runtime) => [
	{ ...runtime, platform: 'darwin', arch: 'arm64' },
	{ ...runtime, platform: 'win32', arch: 'x64' },
]);

// npm can silently skip host optional dependencies. Verify those files and
// both platforms' libvips libraries alongside the explicitly staged binaries.
export function checkNativeFiles(staged, sharpMacVersion, modules = 'node_modules') {
	const macVips = join(modules, '@img/sharp-libvips-darwin-arm64');
	const winSharp = join(modules, '@img/sharp-win32-x64');
	// libvips has its own version, distinct from either npm package version.
	const vipsVersion = (dir) => {
		const { vips } = JSON.parse(readFileSync(join(dir, 'versions.json'), 'utf8'));
		if (typeof vips !== 'string' || !/^\d+\.\d+\.\d+$/.test(vips)) {
			throw new Error('Missing or invalid libvips version in ' + dir);
		}
		return vips;
	};
	const paths = [
		...staged,
		join(modules, '@img/sharp-darwin-arm64/lib', `sharp-darwin-arm64-${sharpMacVersion}.node`),
		join(macVips, 'lib', `libvips-cpp.${vipsVersion(macVips)}.dylib`),
		join(modules, 'sqlite-vec-darwin-arm64/vec0.dylib'),
		join(winSharp, 'lib', 'libvips-42.dll'),
		join(winSharp, 'lib', `libvips-cpp-${vipsVersion(winSharp)}.dll`),
	];
	for (const path of paths) {
		const file = statSync(path, { throwIfNoEntry: false });
		if (!file?.isFile() || file.size === 0) {
			throw new Error('Missing or empty native binary: ' + path);
		}
	}
}
