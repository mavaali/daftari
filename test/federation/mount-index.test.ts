// Per-mount index lifecycle (#297, spec Decision 3): the index-location
// redirect keeps every derived byte under the canonical vault, `index:
// lexical` skips embeddings, and the referenced vault's `.daftari` state is
// never ingested.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildMountIndexes,
  ensureMountIndexFresh,
  reindexMount,
} from "../../src/federation/mount-index.js";
import {
  clearMountRegistry,
  loadMounts,
  type MountRegistry,
  setMountRegistry,
} from "../../src/federation/mounts.js";
import { isIndexFresh } from "../../src/search/reindex.js";
import { indexDbPath } from "../../src/storage/index-db.js";
import { clearConfigCache } from "../../src/utils/config.js";

let base: string;
let canonical: string;
let refRoot: string;

const REF_CONFIG = `
roles:
  researcher:
    read: ["pricing"]
federation:
  principals:
    "human:mihir": { role: researcher }
`;

function doc(title: string, body: string): string {
  return `---
title: ${title}
domain: accumulation
collection: pricing
status: canonical
confidence: high
created: 2026-01-05
updated: 2026-08-01
updated_by: human:ref-owner
provenance: direct
---

${body}
`;
}

async function mountRef(indexMode: "full" | "lexical" = "full"): Promise<MountRegistry> {
  const registry = await loadMounts(
    canonical,
    {
      mounts: [{ alias: "research", path: refRoot, index: indexMode, optional: false }],
      principals: {},
    },
    "human:mihir",
    () => {},
  );
  if (!registry.ok) throw registry.error;
  setMountRegistry(registry.value);
  return registry.value;
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "daftari-fedidx-"));
  canonical = join(base, "canonical");
  mkdirSync(join(canonical, ".daftari"), { recursive: true });
  writeFileSync(join(canonical, ".daftari", "config.yaml"), "roles: {}\n");

  refRoot = join(base, "ref");
  mkdirSync(join(refRoot, ".daftari"), { recursive: true });
  writeFileSync(join(refRoot, ".daftari", "config.yaml"), REF_CONFIG);
  mkdirSync(join(refRoot, "pricing"), { recursive: true });
  writeFileSync(join(refRoot, "pricing", "plan-pro.md"), doc("Plan Pro", "Costs $40/month."));
  clearConfigCache();
});

afterEach(() => {
  clearMountRegistry();
  clearConfigCache();
  rmSync(base, { recursive: true, force: true });
});

describe("per-mount index location", () => {
  it("redirects the mount's index under the canonical .daftari/federation/<alias>/", async () => {
    // lexical: the location property under test is independent of embeddings,
    // and a full-mode build would try to load the model (unavailable offline).
    const registry = await mountRef("lexical");
    const mount = registry.mounts.get("research");
    if (!mount || mount.root === null) throw new Error("mount not loaded");

    // loadMounts realpath-resolves the canonical root before deriving the
    // mount's index directory (src/federation/mounts.ts); on macOS
    // os.tmpdir() is under the /var/folders symlink to /private/var/folders,
    // so the expected value must be canonicalized the same way (#127/#128).
    expect(indexDbPath(mount.root)).toBe(
      join(realpathSync(canonical), ".daftari", "federation", "research", "index.db"),
    );

    const result = await reindexMount(mount);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.documentCount).toBe(1);

    // The db landed in the canonical tree…
    expect(existsSync(join(canonical, ".daftari", "federation", "research", "index.db"))).toBe(
      true,
    );
    // …and NOTHING was created under the referenced root's .daftari — no
    // index.db and no WAL sidecars. Only the config we wrote is there.
    expect(readdirSync(join(refRoot, ".daftari"))).toEqual(["config.yaml"]);
  });

  it("index: lexical skips the embedding pass (vectors off, FTS rows present)", async () => {
    const registry = await mountRef("lexical");
    const mount = registry.mounts.get("research");
    if (!mount) throw new Error("mount not loaded");

    const result = await reindexMount(mount);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.vectorEnabled).toBe(false);
    expect(result.value.embeddedCount).toBe(0);
    expect(result.value.chunkCount).toBeGreaterThan(0);
  });

  it("checks mount contents at startup but uses file stamps on repeated searches", async () => {
    const { mounts } = await mountRef("lexical");
    const mount = mounts.get("research");
    if (!mount?.root) throw new Error("mount not loaded");
    const file = join(mount.root, "pricing", "plan-pro.md");
    const time = new Date(1700000000000);
    utimesSync(file, time, time);
    const local = await import("../../src/storage/local.js");
    const reads = vi.spyOn(local, "readFile");
    try {
      await buildMountIndexes([mount], () => {});
      expect(reads).toHaveBeenCalledWith(file);
      reads.mockClear();
      for (let i = 0; i < 3; i++) {
        expect(await ensureMountIndexFresh(mount)).toEqual({ ok: true, value: null });
      }
      expect(reads).not.toHaveBeenCalled();

      // A new startup and a canonical freshness check still verify bytes.
      await buildMountIndexes([mount], () => {});
      expect(reads).toHaveBeenCalledWith(file);
      reads.mockClear();
      expect(await isIndexFresh(mount.root)).toBe(true);
      expect(reads).toHaveBeenCalledWith(file);

      // Replacing the inode with the same file size and mtime must not hit the cache.
      const replacement = join(mount.root, "replacement.tmp");
      writeFileSync(replacement, doc("Plan Pro", "Costs $60/month."));
      utimesSync(replacement, time, time);
      renameSync(replacement, file);
      expect(await ensureMountIndexFresh(mount)).toMatchObject({
        ok: true,
        value: { documentCount: 1 },
      });
      expect(await isIndexFresh(mount.root)).toBe(true);
      reads.mockClear();
      expect(await ensureMountIndexFresh(mount)).toEqual({ ok: true, value: null });
      expect(reads).not.toHaveBeenCalled();
      unlinkSync(file);
      expect(await ensureMountIndexFresh(mount)).toMatchObject({
        ok: true,
        value: { documentCount: 0 },
      });
    } finally {
      reads.mockRestore();
    }
  });

  it("verifies a lazy mount once even when its existing index is current", async () => {
    const { mounts } = await mountRef("lexical");
    const mount = mounts.get("research");
    if (!mount?.root) throw new Error("mount not loaded");
    expect((await reindexMount(mount)).ok).toBe(true);
    const other = { ...mount };
    const local = await import("../../src/storage/local.js");
    const reads = vi.spyOn(local, "readFile");
    try {
      expect(await ensureMountIndexFresh(other)).toEqual({ ok: true, value: null });
      expect(reads).toHaveBeenCalledTimes(1);
      reads.mockClear();
      expect(await ensureMountIndexFresh(other)).toEqual({ ok: true, value: null });
      expect(reads).not.toHaveBeenCalled();
      expect((await reindexMount(other)).ok).toBe(true);
      expect(reads).toHaveBeenCalledWith(join(mount.root, "pricing", "plan-pro.md"));
    } finally {
      reads.mockRestore();
    }
  });

  it("warns once at startup and reuses a partial mount while the same file remains unreadable", async () => {
    const { mounts } = await mountRef("lexical");
    const mount = mounts.get("research");
    if (!mount?.root) throw new Error("mount not loaded");
    const off = join(mount.root, "pricing", "unreadable.md");
    writeFileSync(off, doc("Plan Max", "Costs $90/month."));
    const local = await import("../../src/storage/local.js");
    const read = local.readFile;
    const failed = vi
      .spyOn(local, "readFile")
      .mockImplementation((path) =>
        path === off ? Promise.resolve({ ok: false, error: new Error("unreadable") }) : read(path),
      );
    try {
      expect(await reindexMount(mount)).toMatchObject({ ok: true, value: { documentCount: 1 } });
      const log: string[] = [];
      await buildMountIndexes([mount], (line) => log.push(line));
      expect(log).toEqual([expect.stringContaining("partial index")]);
      failed.mockClear();
      expect(await ensureMountIndexFresh(mount)).toEqual({ ok: true, value: null });
      expect(failed.mock.calls.map(([path]) => path)).toEqual([off]);
    } finally {
      failed.mockRestore();
    }
    expect(await ensureMountIndexFresh(mount)).toMatchObject({
      ok: true,
      value: { documentCount: 2 },
    });
  });

  it("ensureMountIndexFresh builds once, then no-ops while the mount is unchanged", async () => {
    const registry = await mountRef("lexical");
    const mount = registry.mounts.get("research");
    if (!mount) throw new Error("mount not loaded");

    const first = await ensureMountIndexFresh(mount);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value).not.toBeNull(); // built

    const second = await ensureMountIndexFresh(mount);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value).toBeNull(); // fresh — no rebuild

    // An out-of-band edit to the mount drifts the manifest; the next ensure
    // rebuilds (the vault_reindex / startup path).
    writeFileSync(join(refRoot, "pricing", "plan-max.md"), doc("Plan Max", "Costs $90/month."));
    const third = await ensureMountIndexFresh(mount);
    expect(third.ok).toBe(true);
    if (!third.ok) return;
    expect(third.value).not.toBeNull();
    expect(third.value?.documentCount).toBe(2);
  });
});
