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
		sharpMac: optionalVersion('sharp', '@img/sharp-darwin-arm64'),
		sharpWindows: optionalVersion('sharp', '@img/sharp-win32-x64'),
		vecWindows: optionalVersion('sqlite-vec', 'sqlite-vec-windows-x64'),
	};
}

// The bundle ships better-sqlite3 13 while the npm package stays on 12.
// Version 13 uses Node-API 10, so one binary per platform loads in every Node
// (22.14+) and Electron release, including ones that do not exist yet. Version
// 12 needs a binary per ABI and publishes none for Electron 45. The npm package
// cannot follow until Node 20 support ends: version 13 crashes there.
export const bundledSqlite = {
	version: '13.2.0',
	integrity:
		'sha512-Z8Q/9x/uNyKxA1v4FNodyItRVRw1TeKBrmj32JhxhR0ceNcBY+wMobt/Bv7M7TzwPAXjnZRtNaEsATnUZSKWZQ==',
	prebuilds: ['darwin-arm64.node', 'win32-x64.node'],
};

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
