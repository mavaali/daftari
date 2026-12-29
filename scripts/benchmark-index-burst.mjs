// Run from the repo root with node --import tsx scripts/benchmark-index-burst.mjs [unique|shared|deferred].
// Offline. Exercise the real debounce, SQLite index, vec mirror and vault_search,
// with deterministic file notifications and a 5ms embedding provider stand-in.
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { ok } from "../src/frontmatter/types.ts";
import { getInflightPaths, markIndexing, markIndexReady } from "../src/search/index-state.ts";
import { indexDocument, isIndexFresh, reindexVault } from "../src/search/reindex.ts";
import { resetProviderForTests, setProviderForTests } from "../src/search/vector.ts";
import { startWatcher } from "../src/search/watcher.ts";
import { allDocumentPaths, getDocument, openIndexDb } from "../src/storage/index-db.ts";
import { vaultSearch } from "../src/tools/search.ts";

const schedule = process.argv[2] ?? "unique";
if (!["unique", "shared", "deferred"].includes(schedule)) throw new Error("unknown schedule");
const n = 1000;
const names = Array.from({ length: n }, (_, i) => `policy-${i}.md`);
const root = mkdtempSync(join(tmpdir(), "daftari-burst-"));
const events = Object.assign(new EventEmitter(), { close: async () => {} });
const lag = monitorEventLoopDelay({ resolution: 2 });
const stats = { indexCalls: 0, indexTexts: 0, queryCalls: 0, maxActiveIndexCalls: 0 };
const millis = (n) => Math.round(n * 10) / 10;
const p95 = (xs) => millis([...xs].sort((a, b) => a - b)[Math.ceil(0.95 * xs.length) - 1]);
const requireValue = (r) => {
  if (!r.ok) throw r.error;
  return r.value;
};
const header = (name) =>
  `---\ntitle: ${name}\ncollection: policy\ndomain: accumulation\nstatus: canonical\nconfidence: medium\ncreated: 2026-03-10\nupdated: 2026-05-05\nupdated_by: human:benchmark\nprovenance: direct\n---\n\n`;
const document = (i) => `revised policy ${schedule === "shared" ? Math.floor(i / 10) : i}`;
let active = 0;
let watcher;
try {
  mkdirSync(join(root, ".daftari"));
  setProviderForTests({
    id: "burst",
    dim: 4,
    warm: async () => ok(undefined),
    embed: async (texts) => {
      const query = texts[0].startsWith("find");
      if (query) stats.queryCalls++;
      else {
        stats.indexCalls++;
        stats.indexTexts += texts.length;
        stats.maxActiveIndexCalls = Math.max(stats.maxActiveIndexCalls, ++active);
      }
      await delay(5);
      if (!query) active--;
      return ok(texts.map(() => new Float32Array([1, 0, 0, 0])));
    },
  });
  for (const name of names) writeFileSync(join(root, name), `${header(name)}initial policy\n`);
  requireValue(await reindexVault(root));
  requireValue(await vaultSearch(root, { query: "find policy", limit: 3 }));
  for (const key of Object.keys(stats)) stats[key] = 0;
  for (const [i, name] of names.entries())
    writeFileSync(join(root, name), `${header(name) + document(i)}\n`);
  const completed = new Set();
  const errors = [];
  watcher = startWatcher(root, {
    debounceMs: 1,
    watcherFactory: () => events,
    log: (msg) => errors.push(msg),
    indexFn: async (vault, path) => {
      try {
        return await indexDocument(vault, path);
      } finally {
        completed.add(path);
      }
    },
  });
  const deferred = schedule === "deferred";
  if (deferred) markIndexing();
  lag.enable();
  await delay(10);
  for (const name of names) {
    const path = join(root, name);
    if (deferred) {
      events.emit("unlink", path);
      events.emit("add", path);
    }
    events.emit("change", path);
  }
  if (deferred) await delay(6);
  const started = performance.now();
  const queries = Array.from({ length: 40 }, async (_, i) => {
    const offset = 10 + i * 20;
    await delay(offset);
    const entered = performance.now();
    const response = requireValue(await vaultSearch(root, { query: `find policy ${i}`, limit: 3 }));
    if (!response.hits.length) throw new Error("no search results");
    const end = performance.now();
    return { scheduled: end - started - offset, duration: end - entered };
  });
  if (deferred) markIndexReady();
  while (completed.size < n || getInflightPaths().length !== 0) {
    if (performance.now() - started > 120000)
      throw new Error(`burst timed out, completed ${completed.size}`);
    await delay(5);
  }
  const drainedMs = millis(performance.now() - started);
  const timings = await Promise.all(queries);
  lag.disable();
  const db = requireValue(openIndexDb(root, 4));
  let mismatches = 0;
  try {
    if (allDocumentPaths(db).length !== n) throw new Error("wrong row count");
    for (const [i, name] of names.entries()) {
      const actual = getDocument(db, name);
      if (
        actual?.content.trim() !== document(i) ||
        actual?.title !== name ||
        readFileSync(join(root, name), "utf8") !== `${header(name) + document(i)}\n`
      )
        mismatches++;
    }
  } finally {
    db.close();
  }
  const fresh = await isIndexFresh(root);
  console.log(
    JSON.stringify({
      schedule,
      files: n,
      searches: queries.length,
      p95FromScheduleMs: p95(timings.map((t) => t.scheduled)),
      p95InHandlerMs: p95(timings.map((t) => t.duration)),
      lagP95Ms: millis(lag.percentile(95) / 1e6),
      lagMaxMs: millis(lag.max / 1e6),
      peakRssMiB: millis(process.resourceUsage().maxRSS / 1024),
      ...stats,
      drainedMs,
      currentMs: fresh && !mismatches && !errors.length ? drainedMs : null,
      mismatches,
      fresh,
      errors: errors.length,
    }),
  );
  if (errors.length) console.error(errors[0]);
  if (!fresh || mismatches || errors.length || stats.queryCalls !== queries.length)
    process.exitCode = 1;
} finally {
  lag.disable();
  await watcher?.close();
  resetProviderForTests();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
