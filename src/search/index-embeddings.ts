// The full and incremental indexers share only in-flight cache misses. SQLite
// remains the durable cache. The provider instance scopes its model and
// credentials. Interactive embedQuery never queues behind the indexing backlog.
import { err, ok, type Result } from "../frontmatter/types.js";
import type { EmbeddingProvider } from "./embedding-provider.js";

const MAX_INDEX_CALLS = 2;
// Don't put all 16 independent watcher slots into one slow request. Keep
// a full rebuild's existing multi-chunk commit batches intact.
const SINGLE_FILE_BATCH = 8;
const MAX_BATCH = 64;
const COALESCE_MS = 2;

type Vector = Result<Float32Array>;
interface Job {
  batchSize: number;
  hash: string;
  text: string;
  finish: (result: Vector) => void;
}

function makeQueue(provider: EmbeddingProvider) {
  const pending = new Map<string, Promise<Vector>>();
  const waiting: Job[] = [];
  let active = 0;
  let scheduled = false;

  async function run(batch: Job[]) {
    try {
      const result = await provider.embed(batch.map((job) => job.text));
      for (const [i, job] of batch.entries()) {
        if (!result.ok) job.finish(result);
        else if (result.value[i]?.length !== provider.dim)
          job.finish(err(new Error("invalid embedding dimension")));
        else job.finish(ok(result.value[i]));
      }
    } catch (e) {
      const failure = err(e instanceof Error ? e : new Error(String(e)));
      for (const job of batch) job.finish(failure);
    } finally {
      for (const job of batch) pending.delete(job.hash);
      active--;
      drain();
    }
  }

  function drain() {
    while (active < MAX_INDEX_CALLS && waiting.length) {
      active++;
      void run(waiting.splice(0, waiting[0].batchSize));
    }
  }

  return (hash: string, text: string, batchSize: number) => {
    const existing = pending.get(hash);
    if (existing) return existing;
    const result = new Promise<Vector>((finish) => waiting.push({ hash, text, finish, batchSize }));
    pending.set(hash, result);
    // Batch files that completed their asynchronous reads together.
    if (!scheduled && active < MAX_INDEX_CALLS) {
      scheduled = true;
      setTimeout(() => {
        scheduled = false;
        drain();
      }, COALESCE_MS);
    }
    return result;
  };
}

const queues = new WeakMap<EmbeddingProvider, ReturnType<typeof makeQueue>>();

export async function embedForIndex(
  provider: EmbeddingProvider,
  hashes: string[],
  texts: string[],
): Promise<Result<Float32Array[]>> {
  const queue = queues.get(provider) ?? makeQueue(provider);
  queues.set(provider, queue);
  const batchSize = Math.max(SINGLE_FILE_BATCH, Math.min(MAX_BATCH, hashes.length));
  const results = await Promise.all(hashes.map((hash, i) => queue(hash, texts[i], batchSize)));
  const vectors: Float32Array[] = [];
  for (const result of results) {
    if (!result.ok) return result;
    vectors.push(result.value);
  }
  return ok(vectors);
}
