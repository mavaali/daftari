// Per-mount index lifecycle (#297, spec Decisions 3 and 6).
//
// Each available mount gets its own derived index — built from the mount's
// markdown with the canonical process's OWN embedding provider, stored under
// the canonical `.daftari/federation/<alias>/` via the index-location
// redirect. Startup and explicit reindex verify the files. Between them
// federated search checks the path set and file stamps without rereading
// unchanged documents. There are no watchers on mounts.

import { err, ok, type Result } from "../frontmatter/types.js";
import type { MountVersions, ReindexOptions, ReindexResult } from "../search/reindex.js";
import { checkStartupIndex, reindexVault } from "../search/reindex.js";
import type { LoadedMount } from "./mounts.js";

// A new registry (even for the same root) gets a full first check.
const verified = new WeakMap<LoadedMount, MountVersions>();

// The reindex posture every mount build shares: never ingest the referenced
// vault's `.daftari` state, and skip embeddings for `index: lexical` mounts.
export function mountReindexOptions(mount: LoadedMount): ReindexOptions {
  return {
    skipVaultState: true,
    ...(mount.indexMode === "lexical" ? { lexicalOnly: true } : {}),
  };
}

// Rebuilds one mount's index unconditionally (the vault_reindex {vault} path).
export async function reindexMount(mount: LoadedMount): Promise<Result<ReindexResult, Error>> {
  if (mount.root === null) {
    return err(new Error(`mount "${mount.alias}" is unavailable — its path was not found`));
  }
  const versions: MountVersions = new Map();
  const result = await reindexVault(mount.root, {
    ...mountReindexOptions(mount),
    mountVersions: versions,
  });
  if (result.ok) verified.set(mount, versions);
  return result;
}

// Brings one mount's index up to date if the manifest-vs-disk check says it
// drifted. A repeatable read failure leaves the same document omitted.
// Warn at startup without rerunning the build on every federated search.
export async function ensureMountIndexFresh(
  mount: LoadedMount,
  notice?: (line: string) => void,
): Promise<Result<ReindexResult | null, Error>> {
  if (mount.root === null) {
    return err(new Error(`mount "${mount.alias}" is unavailable — its path was not found`));
  }
  // A failed or concurrent check must not mutate the last good observation.
  const versions: MountVersions = new Map(verified.get(mount));
  const status = await checkStartupIndex(mount.root, versions);
  if (status !== "stale") {
    verified.set(mount, versions);
    const message =
      status === "fresh" ? "index is up to date" : "reusing partial index with unreadable files";
    notice?.(`mount "${mount.alias}": ${message}`);
    return ok(null);
  }
  return reindexMount(mount);
}

// Startup pass over every available mount, sequential by design: mounts share
// the process's embedding provider, and interleaving two cold embed passes
// buys nothing. Failures are reported per mount and never fail the pass —
// a mount whose index cannot build degrades that mount's search, not the
// server (the search path retries via ensureMountIndexFresh).
export async function buildMountIndexes(
  mounts: Iterable<LoadedMount>,
  notice: (line: string) => void,
): Promise<void> {
  for (const mount of mounts) {
    if (mount.root === null) continue;
    verified.delete(mount);
    const result = await ensureMountIndexFresh(mount, notice);
    if (!result.ok) {
      notice(`mount "${mount.alias}": index build failed: ${result.error.message}`);
    } else if (result.value !== null) {
      notice(
        `mount "${mount.alias}": indexed ${result.value.documentCount} docs, ` +
          `${result.value.chunkCount} chunks (vectors ${result.value.vectorEnabled ? "on" : "off"})`,
      );
    }
  }
}
