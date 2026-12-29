import { type BigIntStats, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { readFile, resolveVaultPath } from "../storage/local.js";
import { sha256Hex } from "../utils/hash.js";

function stampOf(st: BigIntStats): string {
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
}

// A high resolution observation around the async read detects a rename or a
// write in progress. Only ENOENT proves absence. A permission or I/O failure
// must never turn into a delete.
export function fileStamp(absPath: string): string | null {
  const st = statSync(absPath, { bigint: true, throwIfNoEntry: false });
  return st ? stampOf(st) : null;
}

// A repeatable omission is distinct from a content hash. Always try the
// read again, even if the file stamp and the failure marker are unchanged.
export const UNREADABLE_PREFIX = "unreadable:";

export interface FileVersion {
  stamp: string;
  version: string;
}

// A warm mount query may reuse a previously verified version. A failed
// stat or a path that no longer resolves must go through the normal read.
export async function stampMatches(
  vaultRoot: string,
  relPath: string,
  stamp: string,
): Promise<boolean> {
  const resolved = resolveVaultPath(vaultRoot, relPath);
  try {
    // Yield to foreground work during a long walk of an unchanged mount.
    return resolved.ok && stampOf(await stat(resolved.value.absPath, { bigint: true })) === stamp;
  } catch {
    return false;
  }
}

type Snapshot =
  | ({ kind: "read"; text: string } & FileVersion)
  | { kind: "failed"; reason: string; version: string | null }
  | { kind: "missing" | "unstable"; reason: string; version: null };

export async function readSnapshot(vaultRoot: string, relPath: string): Promise<Snapshot> {
  const resolved = resolveVaultPath(vaultRoot, relPath);
  if (!resolved.ok) return { kind: "failed", reason: resolved.error.message, version: null };
  const path = resolved.value.absPath;
  try {
    const before = fileStamp(path);
    if (before === null) return { kind: "missing", reason: "file is absent", version: null };
    const file = await readFile(path);
    if (before !== fileStamp(path))
      return { kind: "unstable", reason: "file changed while reading", version: null };
    if (!file.ok)
      return { kind: "failed", reason: file.error.message, version: UNREADABLE_PREFIX + before };
    // A restored timestamp or coarse clock alone cannot certify the parsed bytes.
    return {
      kind: "read",
      text: file.value,
      stamp: before,
      version: sha256Hex(`${before}\0${file.value}`),
    };
  } catch (e) {
    return { kind: "failed", reason: e instanceof Error ? e.message : String(e), version: null };
  }
}
