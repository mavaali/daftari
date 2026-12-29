import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { err, ok, type Result } from "../../src/frontmatter/types.js";
import {
  getIndexStatus,
  getInflightPaths,
  markIndexing,
  markIndexReady,
  resetIndexState,
} from "../../src/search/index-state.js";
import { indexDocument, isIndexFresh, reindexVault } from "../../src/search/reindex.js";
import {
  consumeSelfWrite,
  noteSelfWrite,
  resetSelfWriteState,
} from "../../src/search/self-write.js";
import { embedQuery, resetProviderForTests, setProviderForTests } from "../../src/search/vector.js";
import { startWatcher, type VaultWatcher } from "../../src/search/watcher.js";
import {
  allDocumentPaths,
  deleteDocument,
  getDocument,
  getMeta,
  type IndexDb,
  openIndexDb,
  setMeta,
} from "../../src/storage/index-db.js";

function unwrap<T>(r: Result<T>) {
  if (!r.ok) throw r.error;
  return r.value;
}
function latch() {
  let signal!: () => void;
  const wait = new Promise<void>((resolve) => {
    signal = resolve;
  });
  return { wait, signal };
}
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(test: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!test()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for watcher");
    await delay(5);
  }
}
let root: string;
let watcher: VaultWatcher | undefined;
let pause: ReturnType<typeof block> | undefined;
let calls: string[][];
let offline: boolean;
function block() {
  const started = latch(),
    release = latch();
  return { started, release, used: false };
}
function put(name: string, content: string) {
  writeFileSync(
    join(root, name),
    `---\ntitle: ${name}\ncollection: policy\ndomain: accumulation\nstatus: canonical\nconfidence: medium\ncreated: 2026-03-10\nupdated: 2026-05-05\nupdated_by: human:test\nprovenance: direct\n---\n\n${content}\n`,
  );
}
function inspect<T>(f: (db: IndexDb) => T) {
  const db = unwrap(openIndexDb(root, 4));
  try {
    return f(db);
  } finally {
    db.close();
  }
}
function body(name = "a.md") {
  return inspect((db) => getDocument(db, name)?.content.trim());
}
function watch() {
  const events = Object.assign(new EventEmitter(), { close: async () => {} });
  watcher = startWatcher(root, { watcherFactory: () => events as never, debounceMs: 1 });
  return (event: string, name: string) => events.emit(event, join(root, name));
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "daftari-generation-"));
  mkdirSync(join(root, ".daftari"));
  calls = [];
  offline = false;
  pause = undefined;
  resetIndexState();
  setProviderForTests({
    id: "generation-test",
    dim: 4,
    warm: async () => ok(undefined),
    embed: async (texts) => {
      calls.push(texts);
      if (pause && !pause.used) {
        pause.used = true;
        pause.started.signal();
        await pause.release.wait;
      }
      if (offline) return err(new Error("offline"));
      return ok(texts.map(() => new Float32Array([0, 0, 1, 0])));
    },
  });
  put("a.md", "first");
  put("b.md", "other");
  unwrap(await reindexVault(root));
  calls = [];
});
afterEach(async () => {
  pause?.release.signal();
  await watcher?.close();
  watcher = undefined;
  resetIndexState();
  resetSelfWriteState();
  resetProviderForTests();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});
describe("index publication (#535)", () => {
  it("cannot publish an older file after a later save finishes first", async () => {
    pause = block();
    put("a.md", "older");
    const old = indexDocument(root, "a.md");
    await pause.started.wait;
    put("a.md", "newest");
    try {
      unwrap(await indexDocument(root, "a.md"));
      expect(body()).toBe("newest");
    } finally {
      pause.release.signal();
      await old;
    }
    expect(body()).toBe("newest");
    expect(await isIndexFresh(root)).toBe(true);
  });
  it("reports a successful tool write when its slow index pass overlaps the watcher", async () => {
    const { vaultWrite } = await import("../../src/tools/write.js");
    writeFileSync(join(root, ".daftari/config.yaml"), "version: 1\nauto_commit: false\n");
    const events = Object.assign(new EventEmitter(), { close: async () => {} });
    const started = latch();
    watcher = startWatcher(root, {
      watcherFactory: () => events as never,
      debounceMs: 1,
      indexFn: (vault, path) => {
        const indexing = indexDocument(vault, path);
        started.signal();
        return indexing;
      },
    });
    pause = block();
    const write = vaultWrite(root, {
      path: "a.md",
      body: "slow save\n",
      frontmatter: {},
      agent: "human:test",
    });
    await Promise.race([pause.started.wait, write.then(unwrap)]);
    events.emit("change", join(root, "a.md"));
    await started.wait;
    pause.release.signal();
    expect(unwrap(await write).indexUpdated).toBe(true);
    await until(() => getInflightPaths().length === 0);
    expect(body()).toBe("slow save");
    expect(await consumeSelfWrite(join(root, "a.md"))).toBe(true);
  });
  it("propagates the newest failure even if it finished before the first pass", async () => {
    pause = block();
    put("a.md", "slow");
    const first = indexDocument(root, "a.md");
    await pause.started.wait;
    const middle = indexDocument(root, "a.md");
    writeFileSync(join(root, "a.md"), "---\ntitle: [\n---\n\ntext\n");
    const last = await indexDocument(root, "a.md");
    pause.release.signal();
    expect(last.ok).toBe(false);
    if (!last.ok) expect(last.error.message).toContain("cannot index document");
    expect(await middle).toEqual(last);
    expect(await first).toEqual(last);
    expect(await isIndexFresh(root)).toBe(false);
  });
  it("reconciles edit, creation and deletion during a cold rebuild before returning", async () => {
    pause = block();
    put("a.md", "earlier");
    const full = reindexVault(root);
    await pause.started.wait;
    put("a.md", "current");
    put("c.md", "appeared");
    unlinkSync(join(root, "b.md"));
    pause.release.signal();
    const r = unwrap(await full);
    expect(r.documentCount).toBe(2);
    expect(inspect(allDocumentPaths)).toEqual(["a.md", "c.md"]);
    expect(body()).toBe("current");
    expect(body("c.md")).toBe("appeared");
    expect(await isIndexFresh(root)).toBe(true);
  });
  it("handles an edit without a second event, even at the same size and mtime", async () => {
    const file = join(root, "a.md");
    const time = new Date(1700000000000);
    pause = block();
    put("a.md", "before");
    utimesSync(file, time, time);
    const pending = indexDocument(root, "a.md");
    await pause.started.wait;
    put("a.md", "after!");
    utimesSync(file, time, time);
    pause.release.signal();
    unwrap(await pending);
    expect(body()).toBe("after!");
    expect(await isIndexFresh(root)).toBe(true);
    put("a.md", "third!");
    utimesSync(file, time, time);
    expect(await isIndexFresh(root)).toBe(false);
  });
  it("does not resurrect a document unlinked while its embedding is pending", async () => {
    const fire = watch();
    pause = block();
    put("a.md", "disappears");
    const old = indexDocument(root, "a.md");
    await pause.started.wait;
    unlinkSync(join(root, "a.md"));
    fire("unlink", "a.md");
    try {
      await until(() => !body());
    } finally {
      pause.release.signal();
      await old;
    }
    expect(body()).toBeUndefined();
    expect(await isIndexFresh(root)).toBe(true);
  });
  it("does not let a full rebuild erase a newer incremental publish", async () => {
    pause = block();
    put("a.md", "full snapshot");
    const full = reindexVault(root);
    await pause.started.wait;
    put("a.md", "later incremental");
    try {
      unwrap(await indexDocument(root, "a.md"));
    } finally {
      pause.release.signal();
      unwrap(await full);
    }
    expect(body()).toBe("later incremental");
    expect(await isIndexFresh(root)).toBe(true);
  });
  it("keeps other paths and queries moving and publishes lexical rows on provider failure", async () => {
    pause = block();
    put("a.md", "slow");
    const stalled = indexDocument(root, "a.md");
    await pause.started.wait;
    try {
      expect((await embedQuery("interactive")).ok).toBe(true);
      put("b.md", "unrelated");
      offline = true;
      expect(unwrap(await indexDocument(root, "b.md")).vectorEnabled).toBe(false);
      expect(body("b.md")).toBe("unrelated");
    } finally {
      pause.release.signal();
      await stalled;
    }
    expect(body()).toBe("slow");
    expect(await isIndexFresh(root)).toBe(true);
  });
  it("does not swallow a real external edit immediately after a self-write", async () => {
    const fire = watch();
    noteSelfWrite(join(root, "a.md"));
    put("a.md", "external");
    fire("change", "a.md");
    await until(() => body() === "external");
    expect(await isIndexFresh(root)).toBe(true);
  });
  it("shares outstanding embeddings across paths and cleans up after the last waiter", async () => {
    put("a.md", "same body");
    put("b.md", "same body");
    pause = block();
    const first = indexDocument(root, "a.md");
    await pause.started.wait;
    const second = indexDocument(root, "b.md");
    await delay(35);
    pause.release.signal();
    unwrap(await first);
    unwrap(await second);
    expect(calls.flat().filter((t) => t === "same body")).toHaveLength(1);
    expect(body("b.md")).toBe("same body");
    expect(await isIndexFresh(root)).toBe(true);
  });
  it("rejects the old mtime-only freshness certificate on upgrade", async () => {
    inspect((db) =>
      setMeta(
        db,
        "vault_manifest",
        JSON.stringify(
          Object.fromEntries(
            ["a.md", "b.md"].map((name) => [name, statSync(join(root, name)).mtimeMs]),
          ),
        ),
      ),
    );
    expect(await isIndexFresh(root)).toBe(false);
    unwrap(await reindexVault(root));
    expect(await isIndexFresh(root)).toBe(true);
  });
  it("keeps an unchanged parse skip fresh and detects a repair or a missing valid row", async () => {
    writeFileSync(join(root, "broken.md"), "---\ntitle: [\n---\n\ntext\n");
    const result = unwrap(await reindexVault(root));
    expect(result.skipped.map((file) => file.path)).toEqual(["broken.md"]);
    expect(inspect(allDocumentPaths)).toEqual(["a.md", "b.md"]);
    expect(await isIndexFresh(root)).toBe(true);
    inspect((db) => deleteDocument(db, "b.md"));
    expect(await isIndexFresh(root)).toBe(false);
    unwrap(await indexDocument(root, "b.md"));
    expect(await isIndexFresh(root)).toBe(true);
    put("broken.md", "fixed");
    expect(await isIndexFresh(root)).toBe(false);
    unwrap(await indexDocument(root, "broken.md"));
    expect(body("broken.md")).toBe("fixed");
    expect(await isIndexFresh(root)).toBe(true);
  });

  it("reports a startup failure instead of leaving the tools waiting for indexing", async () => {
    const watchers = await import("../../src/search/watcher.js");
    const { startVaultServices } = await import("../../src/index.js");
    const start = vi.spyOn(watchers, "startWatcher").mockImplementationOnce(() => {
      throw new Error("watcher startup failed");
    });
    try {
      await expect(
        startVaultServices(root, { watch: true, warmEmbeddings: false }),
      ).rejects.toThrow("watcher startup failed");
      expect(getIndexStatus()).toMatchObject({ status: "error", error: "watcher startup failed" });
    } finally {
      start.mockRestore();
    }
  });

  it("skips a redundant startup rebuild without certifying an unreadable file", async () => {
    const indexing = await import("../../src/search/reindex.js");
    const { startVaultServices } = await import("../../src/index.js");
    const storage = await import("../../src/storage/local.js");
    const read = storage.readFile;
    const failed = vi.spyOn(storage, "readFile").mockImplementation(async (path) => {
      if (path === join(root, "b.md")) return err(new Error("unreadable"));
      return read(path);
    });
    const rebuild = vi.spyOn(indexing, "reindexVault");
    async function restart() {
      await startVaultServices(root, { watch: false, warmEmbeddings: false });
      await until(() => getIndexStatus().status !== "indexing");
      expect(getIndexStatus().status).toBe("ready");
    }
    try {
      const result = unwrap(await reindexVault(root));
      expect(result.skipped.map((file) => file.path)).toEqual(["b.md"]);
      rebuild.mockClear();
      await restart();
      expect(rebuild).not.toHaveBeenCalled();
      expect(body("b.md")).toBeUndefined();
      expect(await isIndexFresh(root)).toBe(false);
      put("b.md", "changed while unreadable");
      await restart();
      expect(rebuild).toHaveBeenCalledTimes(1);
      expect(await isIndexFresh(root)).toBe(false);
      // The omission marker still matters if no other documents remain.
      unlinkSync(join(root, "a.md"));
      await restart();
      await restart();
      expect(rebuild).toHaveBeenCalledTimes(2);
      expect(await isIndexFresh(root)).toBe(false);
    } finally {
      failed.mockRestore();
      rebuild.mockRestore();
    }
    expect(await isIndexFresh(root)).toBe(false);
    await restart();
    expect(body("b.md")).toBe("changed while unreadable");
    expect(await isIndexFresh(root)).toBe(true);
  });

  it("rolls back a row replacement if the manifest update fails", async () => {
    const previous = inspect((db) => getMeta(db, "vault_manifest"));
    inspect((db) =>
      db.exec(
        "CREATE TRIGGER fail_cert BEFORE UPDATE ON meta WHEN NEW.key='vault_manifest' BEGIN SELECT RAISE(ABORT,'certificate rejected'); END;",
      ),
    );
    put("a.md", "must roll back");
    const result = await indexDocument(root, "a.md");
    expect(result).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("certificate rejected") },
    });
    expect(body()).toBe("first");
    expect(inspect((db) => getMeta(db, "vault_manifest"))).toBe(previous);
    expect(await isIndexFresh(root)).toBe(false);
  });

  it("only reparses changed files when a rebuild retries after embedding", async () => {
    const parser = await import("../../src/frontmatter/parser.js");
    const parse = vi.spyOn(parser, "parseDocument");
    put("a.md", "replace me");
    put("b.md", "stable input");
    let edited = false;
    try {
      unwrap(
        await reindexVault(root, {
          onProgress: () => {
            if (!edited) put("a.md", "new bytes");
            edited = true;
          },
        }),
      );
      expect(body()).toBe("new bytes");
      expect(body("b.md")).toBe("stable input");
      expect(parse.mock.calls.filter(([text]) => text.includes("stable input"))).toHaveLength(1);
      expect(await isIndexFresh(root)).toBe(true);
    } finally {
      parse.mockRestore();
    }
  });
  it("keeps the last complete index on repeated drift and reuses committed cache batches", async () => {
    let n = 0;
    put("a.md", "unstable 0");
    put("b.md", "stable");
    const r = await reindexVault(root, {
      onProgress: () => {
        put("a.md", `unstable ${++n}`);
      },
    });
    expect(r.ok).toBe(false);
    expect(body()).toBe("first");
    expect(body("b.md")).toBe("other");
    expect(await isIndexFresh(root)).toBe(false);
    expect(n).toBe(3);
    unwrap(await reindexVault(root));
    expect(calls.flat().filter((t) => t === "stable")).toHaveLength(1);
    expect(body()).toBe("unstable 3");
    expect(await isIndexFresh(root)).toBe(true);
  });

  it("does not treat two unstable reads as a verified deletion during a full rebuild", async () => {
    const storage = await import("../../src/storage/local.js");
    const read = storage.readFile;
    let changes = 0;
    const changing = vi.spyOn(storage, "readFile").mockImplementation(async (path) => {
      const file = await read(path);
      if (path === join(root, "a.md")) put("a.md", `during read ${++changes}`);
      return file;
    });
    try {
      expect(await reindexVault(root)).toMatchObject({ ok: false });
      expect(changes).toBeGreaterThanOrEqual(3);
      expect(body()).toBe("first");
      expect(body("b.md")).toBe("other");
    } finally {
      changing.mockRestore();
    }
    expect(await isIndexFresh(root)).toBe(false);
    unwrap(await reindexVault(root));
    expect(body()).toBe(`during read ${changes}`);
    expect(await isIndexFresh(root)).toBe(true);
  });

  it("does not cache failed provider jobs across a retry", async () => {
    offline = true;
    put("a.md", "retry");
    expect(unwrap(await indexDocument(root, "a.md")).vectorEnabled).toBe(false);
    offline = false;
    expect(unwrap(await indexDocument(root, "a.md")).vectorEnabled).toBe(true);
    expect(calls.flat()).toEqual(["retry", "retry"]);
  });

  it("coalesces repeated in-flight events and drains a bounded number of paths after a rebuild", async () => {
    const events = Object.assign(new EventEmitter(), { close: async () => {} });
    const hold = latch();
    const started: string[] = [];
    const running = new Set<string>();
    const overlap: string[] = [];
    watcher = startWatcher(root, {
      watcherFactory: () => events as never,
      debounceMs: 1,
      indexFn: async (_root, path) => {
        started.push(path);
        if (running.has(path)) overlap.push(path);
        running.add(path);
        await hold.wait;
        running.delete(path);
        return ok(undefined);
      },
    });
    markIndexing();
    for (let i = 0; i < 50; i++) events.emit("change", join(root, `${i}.md`));
    await delay(25);
    expect(started).toEqual([]);
    markIndexReady();
    try {
      await until(() => started.length > 1);
      expect(getInflightPaths().length).toBeLessThanOrEqual(16);
      for (let i = 0; i < 3; i++) {
        events.emit("change", join(root, started[0]));
        await delay(8);
      }
    } finally {
      hold.signal();
    }
    await until(() => started.length >= 51 && !getInflightPaths().length);
    expect(started).toHaveLength(51);
    expect(overlap).toEqual([]);
    expect(started.filter((p) => p === started[0])).toHaveLength(2);
  });

  it("drops a stale unlink observation if a replacement arrives during stat", async () => {
    const events = Object.assign(new EventEmitter(), { close: async () => {} });
    const observed = latch(),
      hold = latch();
    const deleted: string[] = [];
    watcher = startWatcher(root, {
      watcherFactory: () => events as never,
      debounceMs: 1,
      statFn: async () => {
        observed.signal();
        await hold.wait;
        return { exists: false };
      },
      deleteFn: async (_root, path) => {
        deleted.push(path);
        return ok(undefined);
      },
    });
    events.emit("unlink", join(root, "a.md"));
    await observed.wait;
    put("a.md", "replacement");
    events.emit("add", join(root, "a.md"));
    hold.signal();
    await until(() => body() === "replacement");
    expect(deleted).toEqual([]);
    expect(await isIndexFresh(root)).toBe(true);
  });

  it("uses the writer's bytes even if the edit predates self-write registration", async () => {
    const fire = watch();
    const path = join(root, "a.md");
    const original = readFileSync(path, "utf8");
    put("a.md", "late registration");
    noteSelfWrite(path, original);
    fire("change", "a.md");
    await until(() => body() === "late registration");
    expect(await isIndexFresh(root)).toBe(true);
  });
  it("has a live watcher before cold startup stages any documents", async () => {
    const watcherModule = await import("../../src/search/watcher.js");
    const { startVaultServices } = await import("../../src/index.js");
    const realStart = watcherModule.startWatcher;
    const start = vi.spyOn(watcherModule, "startWatcher").mockImplementation((vault, opts) => {
      watcher = realStart(vault, opts);
      return watcher;
    });
    pause = block();
    put("a.md", "cold");
    try {
      await startVaultServices(root, { watch: true, warmEmbeddings: false });
      await pause.started.wait;
      expect(start).toHaveBeenCalledTimes(1);
      expect(getIndexStatus().status).toBe("indexing");
      put("a.md", "cold edit");
      put("c.md", "new");
      unlinkSync(join(root, "b.md"));
      pause.release.signal();
      await until(() => getIndexStatus().status !== "indexing");
      expect(getIndexStatus().status).toBe("ready");
      expect(inspect(allDocumentPaths)).toEqual(["a.md", "c.md"]);
      expect(body()).toBe("cold edit");
      expect(await isIndexFresh(root)).toBe(true);
      put("a.md", "live edit");
      await until(() => body() === "live edit");
      await until(() => getInflightPaths().length === 0);
    } finally {
      pause.release.signal();
      start.mockRestore();
    }
  }, 15000);
  it("keeps watcher work and search moving while one provider request stalls", async () => {
    const fire = watch();
    pause = block();
    for (let i = 0; i < 24; i++) {
      put(`n${i}.md`, `independent ${i}`);
      fire("add", `n${i}.md`);
    }
    await pause.started.wait;
    try {
      await until(() => inspect(allDocumentPaths).length > 2);
      expect((await embedQuery("interactive")).ok).toBe(true);
    } finally {
      pause.release.signal();
    }
    await until(() => inspect(allDocumentPaths).length === 26 && getInflightPaths().length === 0);
    expect(await isIndexFresh(root)).toBe(true);
  });
  it("keeps an ignored file out when an older embedding outlives a rebuild", async () => {
    pause = block();
    put("a.md", "about to be ignored");
    const old = indexDocument(root, "a.md");
    await pause.started.wait;
    try {
      writeFileSync(join(root, ".daftari/config.yaml"), "ignore: [a.md]\n");
      unwrap(await reindexVault(root));
      expect(body()).toBeUndefined();
    } finally {
      pause.release.signal();
      await old;
    }
    expect(body()).toBeUndefined();
    expect(await isIndexFresh(root)).toBe(true);
  });

  it("restages unchanged files when the projected fields change during a retry", async () => {
    const file = join(root, "b.md");
    writeFileSync(file, readFileSync(file, "utf8").replace("---\n", "---\npriority: 9\n"));
    put("a.md", "new bytes");
    unwrap(
      await reindexVault(root, {
        onProgress: () =>
          writeFileSync(
            join(root, ".daftari/config.yaml"),
            "schema_extensions:\n  priority:\n    type: number\nindexed_fields: [priority]\n",
          ),
      }),
    );
    expect(
      inspect((db) =>
        db
          .prepare(
            "SELECT number_value FROM document_fields WHERE field='priority' AND path='b.md'",
          )
          .pluck()
          .get(),
      ),
    ).toBe(9);
    expect(await isIndexFresh(root)).toBe(true);
  });
  it("cannot certify rows projected under the previous indexed fields", async () => {
    const path = join(root, "a.md");
    put("a.md", "new policy");
    writeFileSync(path, readFileSync(path, "utf8").replace("---\n", "---\npriority: 4\n"));
    const priority = () =>
      inspect((db) =>
        db
          .prepare(
            "SELECT number_value FROM document_fields WHERE field='priority' AND path='a.md'",
          )
          .pluck()
          .get(),
      );
    pause = block();
    const old = indexDocument(root, "a.md");
    await pause.started.wait;
    try {
      writeFileSync(
        join(root, ".daftari/config.yaml"),
        "schema_extensions:\n  priority:\n    type: number\nindexed_fields: [priority]\n",
      );
      unwrap(await reindexVault(root, { lexicalOnly: true }));
      expect(priority()).toBe(4);
    } finally {
      pause.release.signal();
      await old;
    }
    expect(await isIndexFresh(root)).toBe(true);
    expect(priority()).toBe(4);
  });
  it("rechecks an unlink even when no add event follows the negative stat", async () => {
    const events = Object.assign(new EventEmitter(), { close: async () => {} });
    watcher = startWatcher(root, {
      watcherFactory: () => events as never,
      debounceMs: 1,
      statFn: async () => {
        put("a.md", "recreated during stat");
        return { exists: false };
      },
    });
    unlinkSync(join(root, "a.md"));
    events.emit("unlink", join(root, "a.md"));
    await until(() => body() === "recreated during stat");
    expect(await isIndexFresh(root)).toBe(true);
  });
  it("retains the entire old index if full publication aborts", async () => {
    const previous = inspect((db) => getMeta(db, "vault_manifest"));
    inspect((db) =>
      db.exec(
        "CREATE TRIGGER fail_full_cert BEFORE INSERT ON meta WHEN NEW.key='vault_manifest' BEGIN SELECT RAISE(ABORT,'certificate rejected'); END;",
      ),
    );
    put("a.md", "new snapshot");
    unlinkSync(join(root, "b.md"));
    put("c.md", "new file");
    expect(await reindexVault(root)).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("certificate rejected") },
    });
    expect(inspect(allDocumentPaths)).toEqual(["a.md", "b.md"]);
    expect(body()).toBe("first");
    expect(body("b.md")).toBe("other");
    expect(inspect((db) => getMeta(db, "vault_manifest"))).toBe(previous);
    expect(await isIndexFresh(root)).toBe(false);
  });
});
