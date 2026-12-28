import { statSync } from 'node:fs';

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
	const windowsVersion = (owner, name) => {
		const locked = version(name);
		const expected = packages['node_modules/' + owner]?.optionalDependencies?.[name];
		if (locked !== expected) {
			throw new Error(name + ' ' + locked + ' does not match ' + owner + ' requirement ' + expected);
		}
		return locked;
	};
	return {
		sqlite: version('better-sqlite3'),
		sharpWindows: windowsVersion('sharp', '@img/sharp-win32-x64'),
		vecWindows: windowsVersion('sqlite-vec', 'sqlite-vec-windows-x64'),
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

// A successful extraction can still put a binary at the wrong path.
export function checkNativeFiles(paths) {
	for (const path of paths) {
		const file = statSync(path, { throwIfNoEntry: false });
		if (!file?.isFile() || file.size === 0) {
			throw new Error('Missing or empty native binary: ' + path);
		}
	}
}
