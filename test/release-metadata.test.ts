// release-metadata.test.ts — slrf: server.json (MCP registry) and
// manifest.json (MCPB) must carry package.json's version and the registered
// tool list. They drifted to 1.32.0 / 3.13.1 while npm shipped 3.16.0 — the
// registry then rejects or mislabels the publish. Fix drift with
// `npm run sync:release` (after `npm run build`).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { checkNativeFiles, nativeTargets, nativeVersions } from "../scripts/mcpb-native.mjs";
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
      sqlite: packages["node_modules/better-sqlite3"].version,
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

  it.each([
    ["darwin", "arm64"],
    ["win32", "x64"],
  ])("stages SQLite for Node 22/24 and Electron 39–42 on %s-%s", (platform, arch) => {
    const planned = nativeTargets
      .filter((t) => t.platform === platform && t.arch === arch)
      .map((t) => `${t.runtime}-${t.abi}`);
    expect(planned).toEqual(
      expect.arrayContaining([
        "node-127",
        "node-137",
        "electron-140",
        "electron-143",
        "electron-145",
        "electron-146",
      ]),
    );
  });

  it("fails the pack if an extracted binary is missing", () => {
    expect(() => checkNativeFiles(["manifest.json", "missing/vec0.dll"])).toThrow(/vec0\.dll/);
  });

  it("limits the desktop runtime to the two bundled Node majors", () => {
    // The locked PDF runtime also requires Node 22.13 or later on the 22 line.
    expect(manifest.compatibility.runtimes.node).toBe("^22.13.0 || ^24.0.0");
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
