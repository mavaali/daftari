// release-metadata.test.ts — slrf: server.json (MCP registry) and
// manifest.json (MCPB) must carry package.json's version and the registered
// tool list. They drifted to 1.32.0 / 3.13.1 while npm shipped 3.16.0 — the
// registry then rejects or mislabels the publish. Fix drift with
// `npm run sync:release` (after `npm run build`).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { bundledSqlite, checkNativeFiles, nativeVersions } from "../scripts/mcpb-native.mjs";
import { registeredToolNames } from "../src/server.js";

const read = (f: string) => JSON.parse(readFileSync(resolve(f), "utf-8"));
const pkg = read("package.json");
const serverJson = read("server.json");
const manifest = read("manifest.json");

describe("release metadata stays in sync with package.json", () => {
  it("server.json version and npm package version match", () => {
    expect(serverJson.version).toBe(pkg.version);
    for (const p of serverJson.packages) {
      expect(p.identifier).toBe(pkg.name);
      expect(p.version).toBe(pkg.version);
    }
  });

  it("server.json name matches package.json mcpName (registry ownership check)", () => {
    expect(serverJson.name).toBe(pkg.mcpName);
  });

  it("uses the locked native versions for the desktop bundle", () => {
    const packages = read("package-lock.json").packages;
    const versions = nativeVersions(packages);
    expect(versions).toEqual({
      sharpMac: packages["node_modules/sharp"].optionalDependencies["@img/sharp-darwin-arm64"],
      sharpWindows: packages["node_modules/sharp"].optionalDependencies["@img/sharp-win32-x64"],
      vecWindows:
        packages["node_modules/sqlite-vec"].optionalDependencies["sqlite-vec-windows-x64"],
    });
  });

  it("refuses an absent or mismatched Windows package before packing", () => {
    const packages = read("package-lock.json").packages;
    delete packages["node_modules/sqlite-vec-windows-x64"];
    expect(() => nativeVersions(packages)).toThrow(/sqlite-vec-windows-x64/);
    const drift = read("package-lock.json").packages;
    drift["node_modules/@img/sharp-win32-x64"].version = "0.0.0";
    expect(() => nativeVersions(drift)).toThrow(/sharp-win32-x64/);
  });

  it("bundles a Node-API better-sqlite3 binary for each desktop platform", () => {
    // Below 13 each Electron major needs its own binary, and a missing one
    // breaks every search in Claude Desktop.
    expect(Number(bundledSqlite.version.split(".")[0])).toBeGreaterThanOrEqual(13);
    expect(bundledSqlite.prebuilds).toEqual(["darwin-arm64.node", "win32-x64.node"]);
  });

  it("rejects each missing macOS addon or supporting library even if npm succeeded", () => {
    const root = mkdtempSync(resolve(tmpdir(), "daftari-native-"));
    try {
      // Different package and library versions catch accidental use of the Sharp
      // version for libvips. These fixtures also run on Linux CI.
      const put = (path: string, text = "fixture") => {
        const file = resolve(root, path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, text);
        return file;
      };
      put("@img/sharp-libvips-darwin-arm64/versions.json", '{"vips":"8.15.1"}');
      put("@img/sharp-win32-x64/versions.json", '{"vips":"8.17.3"}');
      const files = [
        put("@img/sharp-darwin-arm64/lib/sharp-darwin-arm64-0.35.1.node"),
        put("@img/sharp-libvips-darwin-arm64/lib/libvips-cpp.8.15.1.dylib"),
        put("sqlite-vec-darwin-arm64/vec0.dylib"),
        put("@img/sharp-win32-x64/lib/libvips-42.dll"),
        put("@img/sharp-win32-x64/lib/libvips-cpp-8.17.3.dll"),
      ];
      const staged = put("sqlite-vec-windows-x64/vec0.dll");
      const check = () => checkNativeFiles([staged], "0.35.1", root);
      expect(check).not.toThrow();
      for (const file of [...files, staged]) {
        rmSync(file);
        expect(check).toThrow(file);
        put(file);
      }
      writeFileSync(files[1], "");
      expect(check).toThrow(files[1]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("limits the desktop runtime to the two bundled Node majors", () => {
    // better-sqlite3 13 needs Node-API 10, which Node 22 gained in 22.14.
    expect(manifest.compatibility.runtimes.node).toBe("^22.14.0 || ^24.0.0");
  });

  it("manifest.json version matches", () => {
    expect(manifest.version).toBe(pkg.version);
  });

  it("manifest.json lists every registered tool", () => {
    expect((manifest.tools ?? []).map((t: { name: string }) => t.name).sort()).toEqual(
      registeredToolNames().sort(),
    );
  });
});
