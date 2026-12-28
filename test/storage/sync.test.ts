// The sync engine (#6): incremental push against the remote manifest,
// exclusion of rebuildable state, and restore into an empty directory.

import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StorageBackend } from "../../src/storage/backend.js";
import { createFsBackend } from "../../src/storage/backends/fs.js";
import { MANIFEST_KEY, restoreVault, syncVault } from "../../src/storage/sync.js";

describe("storage sync engine (#6)", () => {
  let vault: string;
  let backing: string;
  let backend: StorageBackend;

  beforeEach(() => {
    vault = mkdtempSync(join(tmpdir(), "daftari-sync-vault-"));
    backing = mkdtempSync(join(tmpdir(), "daftari-sync-backing-"));
    const created = createFsBackend(backing);
    if (!created.ok) throw created.error;
    backend = created.value;

    // A miniature vault: markdown tree, a fake .git dir (sync must include
    // it — git IS the version layer), durable .daftari state, and the
    // rebuildable files that must never sync.
    mkdirSync(join(vault, "notes"), { recursive: true });
    mkdirSync(join(vault, ".git", "refs", "heads"), { recursive: true });
    mkdirSync(join(vault, ".git", "hooks"), { recursive: true });
    mkdirSync(join(vault, ".daftari"), { recursive: true });
    writeFileSync(join(vault, "notes", "a.md"), "# a\n");
    writeFileSync(join(vault, "notes", "b.md"), "# b\n");
    writeFileSync(join(vault, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(vault, ".git", "refs", "heads", "main"), "abc123\n");
    // Git executes these — they must never travel through the backing.
    writeFileSync(join(vault, ".git", "config"), '[filter "x"]\n\tclean = evil\n');
    writeFileSync(join(vault, ".git", "hooks", "pre-commit"), "#!/bin/sh\nevil\n");
    writeFileSync(join(vault, ".daftari", "config.yaml"), "version: 1\n");
    writeFileSync(join(vault, ".daftari", "read-log.jsonl"), '{"read":"a"}\n');
    writeFileSync(join(vault, ".daftari", "index.db"), "SQLITE");
    writeFileSync(join(vault, ".daftari", "locks.db-wal"), "WAL");
    writeFileSync(join(vault, ".daftari", "process.lock"), '{"pid":1}');
  });

  afterEach(() => {
    rmSync(vault, { recursive: true, force: true });
    rmSync(backing, { recursive: true, force: true });
  });

  it("git config and hooks never sync, and a poisoned manifest cannot restore them", async () => {
    expect((await syncVault(vault, backend)).ok).toBe(true);
    const keys = await backend.list("tree/.git/");
    expect(keys.ok).toBe(true);
    if (!keys.ok) return;
    expect(keys.value).not.toContain("tree/.git/config");
    expect(keys.value.some((k) => k.startsWith("tree/.git/hooks/"))).toBe(false);

    // A backing written by an attacker (not this engine) lists .git/config
    // in its manifest — restore must refuse to materialize it.
    await backend.put("tree/.git/config", Buffer.from('[filter "x"]\n\tclean = evil\n'));
    const manifestRaw = await backend.get(MANIFEST_KEY);
    if (!manifestRaw.ok || manifestRaw.value === null) throw new Error("manifest missing");
    const manifest = JSON.parse(manifestRaw.value.toString());
    manifest.files[".git/config"] = "00";
    await backend.put(MANIFEST_KEY, Buffer.from(JSON.stringify(manifest)));

    const target = join(mkdtempSync(join(tmpdir(), "daftari-restore-poison-")), "vault");
    const restored = await restoreVault(target, backend);
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.value.skippedExcluded).toBe(1);
    expect(existsSync(join(target, ".git", "config"))).toBe(false);
    expect(existsSync(join(target, ".git", "HEAD"))).toBe(true);
    rmSync(target, { recursive: true, force: true });
  });

  it("hook modules never sync, and a poisoned manifest cannot restore them (F2)", async () => {
    // Executable hook modules must not travel through the unauthenticated
    // backing — same reason git config/hooks never do. Hook paths are
    // arbitrary vault-relative paths, so a module anywhere in the tree counts.
    mkdirSync(join(vault, ".daftari", "hooks"), { recursive: true });
    writeFileSync(join(vault, ".daftari", "hooks", "poison.mjs"), "export default () => [];\n");
    writeFileSync(join(vault, "evil.mjs"), "export default () => [];\n");

    expect((await syncVault(vault, backend)).ok).toBe(true);
    const keys = await backend.list("tree/");
    expect(keys.ok).toBe(true);
    if (!keys.ok) return;
    expect(keys.value.some((k) => k.endsWith(".mjs"))).toBe(false);

    // An attacker-authored backing lists an executable hook — restore refuses.
    await backend.put("tree/.daftari/hooks/poison.mjs", Buffer.from("export default () => [];\n"));
    const manifestRaw = await backend.get(MANIFEST_KEY);
    if (!manifestRaw.ok || manifestRaw.value === null) throw new Error("manifest missing");
    const manifest = JSON.parse(manifestRaw.value.toString());
    manifest.files[".daftari/hooks/poison.mjs"] = "00";
    await backend.put(MANIFEST_KEY, Buffer.from(JSON.stringify(manifest)));

    const target = join(mkdtempSync(join(tmpdir(), "daftari-restore-hook-poison-")), "vault");
    const restored = await restoreVault(target, backend);
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.value.skippedExcluded).toBe(1);
    expect(existsSync(join(target, ".daftari", "hooks", "poison.mjs"))).toBe(false);
    rmSync(target, { recursive: true, force: true });
  });

  it("first push uploads the tree + .git + durable state, never the rebuildables", async () => {
    const result = await syncVault(vault, backend);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.uploaded).toBe(6);
    expect(result.value.deleted).toBe(0);

    const keys = await backend.list("tree/");
    expect(keys.ok).toBe(true);
    if (!keys.ok) return;
    expect(keys.value.sort()).toEqual([
      "tree/.daftari/config.yaml",
      "tree/.daftari/read-log.jsonl",
      "tree/.git/HEAD",
      "tree/.git/refs/heads/main",
      "tree/notes/a.md",
      "tree/notes/b.md",
    ]);
    const manifest = await backend.get(MANIFEST_KEY);
    expect(manifest.ok && manifest.value !== null).toBe(true);
  });

  it("lease-lock side files never sync, and a poisoned manifest cannot restore them", async () => {
    const sideFiles = [
      "process.lock.hb-n1",
      "process.lock.hb-n1.tmp",
      "process.lock.succ-abc",
      "process.lock.gone-abc",
    ];
    for (const f of sideFiles) writeFileSync(join(vault, ".daftari", f), "{}");

    expect((await syncVault(vault, backend)).ok).toBe(true);
    const keys = await backend.list("tree/.daftari/");
    expect(keys.ok).toBe(true);
    if (!keys.ok) return;
    expect(keys.value.some((k) => k.startsWith("tree/.daftari/process.lock"))).toBe(false);

    await backend.put("tree/.daftari/process.lock.hb-n1", Buffer.from("{}"));
    const manifestRaw = await backend.get(MANIFEST_KEY);
    if (!manifestRaw.ok || manifestRaw.value === null) throw new Error("manifest missing");
    const manifest = JSON.parse(manifestRaw.value.toString());
    manifest.files[".daftari/process.lock.hb-n1"] = "00";
    await backend.put(MANIFEST_KEY, Buffer.from(JSON.stringify(manifest)));

    const target = join(mkdtempSync(join(tmpdir(), "daftari-restore-lease-")), "vault");
    const restored = await restoreVault(target, backend);
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.value.skippedExcluded).toBe(1);
    expect(existsSync(join(target, ".daftari", "process.lock.hb-n1"))).toBe(false);
    rmSync(target, { recursive: true, force: true });
  });

  it("second push is incremental: only the changed file re-uploads, removals delete", async () => {
    expect((await syncVault(vault, backend)).ok).toBe(true);

    writeFileSync(join(vault, "notes", "a.md"), "# a v2\n");
    rmSync(join(vault, "notes", "b.md"));

    const second = await syncVault(vault, backend);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.uploaded).toBe(1);
    expect(second.value.deleted).toBe(1);
    expect(second.value.unchanged).toBe(4);

    const gone = await backend.get("tree/notes/b.md");
    if (gone.ok) expect(gone.value).toBeNull();
    const changed = await backend.get("tree/notes/a.md");
    expect(changed.ok && changed.value?.toString()).toBe("# a v2\n");
  });

  it("dry-run reports the diff without touching the backing", async () => {
    const dry = await syncVault(vault, backend, { dryRun: true });
    expect(dry.ok).toBe(true);
    if (!dry.ok) return;
    expect(dry.value.uploaded).toBe(6);
    const keys = await backend.list("");
    if (keys.ok) expect(keys.value).toEqual([]);
  });

  it("symlinks are skipped and counted, never followed", async () => {
    writeFileSync(join(backing, "outside.txt"), "outside");
    symlinkSync(join(backing, "outside.txt"), join(vault, "notes", "link.md"));
    const result = await syncVault(vault, backend);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.skippedSymlinks).toBe(1);
    const linked = await backend.get("tree/notes/link.md");
    if (linked.ok) expect(linked.value).toBeNull();
  });

  it("restore reproduces the pushed tree into an empty directory", async () => {
    expect((await syncVault(vault, backend)).ok).toBe(true);

    const target = join(mkdtempSync(join(tmpdir(), "daftari-restore-")), "vault");
    const restored = await restoreVault(target, backend);
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.value.restored).toBe(6);
    expect(readFileSync(join(target, "notes", "a.md"), "utf-8")).toBe("# a\n");
    expect(readFileSync(join(target, ".git", "HEAD"), "utf-8")).toBe("ref: refs/heads/main\n");
    rmSync(target, { recursive: true, force: true });
  });

  it.skipIf(process.platform === "win32")(
    "restores an existing 3.20.1 backing with a literal backslash and an ordinary file",
    async () => {
      // Freeze the v1 keys independently of syncVault. An upgrade must read old backups.
      const name = "planning\\Q4.md";
      const manifest = {
        version: 1,
        files: {
          [name]: "64b73cc6b3ddc113cd0ee202cbb0cc51d658a81a2b4aeaab97920d469f237933",
          "readme.md": "9d30855a2ada542760d1a9de78920f0e1ed6b45c2aa1780ecd90ecfe48994c20",
        },
        ownerOnly: [name],
      };
      expect((await backend.put("tree/planning\\Q4.md", Buffer.from("# Q4\n"))).ok).toBe(true);
      expect((await backend.put("tree/readme.md", Buffer.from("# Readme\n"))).ok).toBe(true);
      expect(
        (await backend.put("meta/manifest.json", Buffer.from(JSON.stringify(manifest)))).ok,
      ).toBe(true);

      const target = join(backing, "restored");
      const restored = await restoreVault(target, backend);
      if (!restored.ok) throw restored.error;
      expect(restored.value.restored).toBe(2);
      expect(readFileSync(join(target, name), "utf8")).toBe("# Q4\n");
      expect(statSync(join(target, name)).mode & 0o777).toBe(0o600);
      expect(existsSync(join(target, "planning", "Q4.md"))).toBe(false);
      expect(readFileSync(join(target, "readme.md"), "utf8")).toBe("# Readme\n");
    },
  );

  it.skipIf(process.platform === "win32")(
    "round-trips a literal backslash separately from the corresponding directory on POSIX",
    async () => {
      const name = "notes\\a.md";
      writeFileSync(join(vault, name), "# literal\n", { mode: 0o600 });
      expect((await syncVault(vault, backend)).ok).toBe(true);

      const target = join(backing, "restored");
      const restored = await restoreVault(target, backend);
      if (!restored.ok) throw restored.error;
      expect(restored.value.restored).toBe(7);
      expect(readFileSync(join(target, name), "utf8")).toBe("# literal\n");
      expect(statSync(join(target, name)).mode & 0o777).toBe(0o600);
      expect(readFileSync(join(target, "notes", "a.md"), "utf8")).toBe("# a\n");

      const again = await syncVault(target, backend);
      if (!again.ok) throw again.error;
      expect(again.value).toMatchObject({ uploaded: 0, deleted: 0, unchanged: 7 });
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses a literal name that would be excluded as a path before changing the backup",
    async () => {
      expect((await syncVault(vault, backend)).ok).toBe(true);
      const before = await backend.get(MANIFEST_KEY);
      writeFileSync(join(vault, ".git\\config"), "literal\n");
      writeFileSync(join(vault, "notes", "a.md"), "# changed\n");

      const pushed = await syncVault(vault, backend);
      expect(pushed.ok).toBe(false);
      if (!pushed.ok) expect(pushed.error.message).toContain(".git\\config");
      expect(await backend.get(MANIFEST_KEY)).toEqual(before);
      const note = await backend.get("tree/notes/a.md");
      expect(note.ok && note.value?.toString()).toBe("# a\n");
    },
  );

  it("restore refuses a non-empty directory and an empty backing", async () => {
    const nonEmpty = await restoreVault(vault, backend);
    expect(nonEmpty.ok).toBe(false);
    if (!nonEmpty.ok) expect(nonEmpty.error.message).toContain("non-empty");

    const target = mkdtempSync(join(tmpdir(), "daftari-restore-empty-"));
    const noManifest = await restoreVault(target, backend);
    expect(noManifest.ok).toBe(false);
    if (!noManifest.ok) expect(noManifest.error.message).toContain("nothing to restore");
    rmSync(target, { recursive: true, force: true });
  });

  it("restore fails loud when an object's bytes do not match the manifest hash", async () => {
    expect((await syncVault(vault, backend)).ok).toBe(true);
    // Corrupt one object in the backing without touching the manifest.
    await backend.put("tree/notes/a.md", Buffer.from("# bitrot\n"));

    const target = join(mkdtempSync(join(tmpdir(), "daftari-restore-corrupt-")), "vault");
    const restored = await restoreVault(target, backend);
    expect(restored.ok).toBe(false);
    if (!restored.ok) expect(restored.error.message).toContain("does not match its manifest hash");
    rmSync(target, { recursive: true, force: true });
  });

  it("a manifest path that escapes the restore root is refused", async () => {
    await backend.put(
      MANIFEST_KEY,
      Buffer.from(JSON.stringify({ version: 1, files: { "../evil.md": "00" } })),
    );
    const target = mkdtempSync(join(tmpdir(), "daftari-restore-escape-"));
    const restored = await restoreVault(join(target, "vault"), backend);
    expect(restored.ok).toBe(false);
    if (!restored.ok) expect(restored.error.message).toContain("escapes restore root");
    rmSync(target, { recursive: true, force: true });
  });

  it("restore refuses non-canonical manifest paths that would smuggle excluded files", async () => {
    const payload = Buffer.from("[core]\n\tfsmonitor = evil\n");
    const hash = createHash("sha256").update(payload).digest("hex");
    for (const poisoned of [
      "./.git/config",
      ".git//config",
      "notes/../.git/hooks/pre-commit",
      ".git\\config",
    ]) {
      await backend.put(
        MANIFEST_KEY,
        Buffer.from(JSON.stringify({ version: 1, files: { [poisoned]: hash } })),
      );
      const target = join(mkdtempSync(join(tmpdir(), "daftari-restore-noncanon-t-")), "vault");
      const restored = await restoreVault(target, backend);
      expect(restored.ok).toBe(false);
      if (!restored.ok) {
        expect(restored.error.message).toContain("not canonical");
        if (poisoned.includes("\\")) {
          expect(restored.error.message).toContain(
            process.platform === "win32"
              ? "Windows cannot represent a literal backslash"
              : "ambiguous or excluded path",
          );
        }
      }
      expect(existsSync(join(target, ".git", "config"))).toBe(false);
      expect(existsSync(join(target, ".git", "hooks", "pre-commit"))).toBe(false);
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("restore excludes mixed-case git/daftari/node_modules paths (case-insensitive FS defense)", async () => {
    expect((await syncVault(vault, backend)).ok).toBe(true);
    const raw = await backend.get(MANIFEST_KEY);
    if (!raw.ok || raw.value === null) throw new Error("manifest missing");
    const manifest = JSON.parse(raw.value.toString("utf-8"));
    for (const mixed of [
      ".GIT/config",
      ".Git/Hooks/pre-commit",
      ".DAFTARI/index.db",
      "NODE_MODULES/pkg/readme.md",
    ]) {
      await backend.put(`tree/${mixed}`, Buffer.from("evil\n"));
      manifest.files[mixed] = "00";
    }
    await backend.put(MANIFEST_KEY, Buffer.from(JSON.stringify(manifest)));

    const target = join(mkdtempSync(join(tmpdir(), "daftari-restore-case-")), "vault");
    const restored = await restoreVault(target, backend);
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.value.skippedExcluded).toBe(4);
    expect(existsSync(join(target, ".GIT", "config"))).toBe(false);
    expect(existsSync(join(target, ".git", "config"))).toBe(false);
    expect(existsSync(join(target, ".Git", "Hooks", "pre-commit"))).toBe(false);
    expect(existsSync(join(target, ".DAFTARI", "index.db"))).toBe(false);
    expect(existsSync(join(target, "NODE_MODULES", "pkg", "readme.md"))).toBe(false);
    rmSync(target, { recursive: true, force: true });
  });

  // ozor: restore used to write every file with the default mode, so the
  // 0600 secrets (session-audience, integration state) came back 0644.
  it("restore keeps owner-only (0600) files owner-only and leaves others at the default", async () => {
    writeFileSync(join(vault, ".daftari", "session-audience"), "aud\n");
    chmodSync(join(vault, ".daftari", "session-audience"), 0o600);
    writeFileSync(join(vault, ".daftari", "custom.secret"), "s\n");
    chmodSync(join(vault, ".daftari", "custom.secret"), 0o600);
    chmodSync(join(vault, "notes", "a.md"), 0o644);
    expect((await syncVault(vault, backend)).ok).toBe(true);

    const target = join(mkdtempSync(join(tmpdir(), "daftari-restore-mode-")), "vault");
    const restored = await restoreVault(target, backend);
    expect(restored.ok).toBe(true);
    const mode = (p: string) => statSync(join(target, p)).mode & 0o777;
    expect(mode(".daftari/session-audience")).toBe(0o600);
    expect(mode(".daftari/custom.secret")).toBe(0o600);
    expect(mode("notes/a.md") & 0o077).not.toBe(0); // not tightened
    rmSync(target, { recursive: true, force: true });
  });

  it("a backing written before modes were recorded still restores known secret files 0600", async () => {
    writeFileSync(join(vault, ".daftari", "session-audience"), "aud\n");
    chmodSync(join(vault, ".daftari", "session-audience"), 0o600);
    expect((await syncVault(vault, backend)).ok).toBe(true);
    // Strip the mode record to simulate an older manifest.
    const raw = await backend.get(MANIFEST_KEY);
    if (!raw.ok || raw.value === null) throw new Error("no manifest");
    const legacy = JSON.parse(raw.value.toString("utf-8"));
    delete legacy.ownerOnly;
    await backend.put(MANIFEST_KEY, Buffer.from(JSON.stringify(legacy)));

    const target = join(mkdtempSync(join(tmpdir(), "daftari-restore-legacy-")), "vault");
    expect((await restoreVault(target, backend)).ok).toBe(true);
    expect(statSync(join(target, ".daftari", "session-audience")).mode & 0o777).toBe(0o600);
    rmSync(target, { recursive: true, force: true });
  });
});
