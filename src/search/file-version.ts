import { statSync } from "node:fs";
import { readFile, resolveVaultPath } from "../storage/local.js";
import { sha256Hex } from "../utils/hash.js";

// A high resolution observation around the async read detects a rename or a
// write in progress. Only ENOENT proves absence. A permission or I/O failure
// must never turn into a delete.
export function fileStamp(absPath: string): string | null {
  const st = statSync(absPath, { bigint: true, throwIfNoEntry: false });
  return st ? [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":") : null;
}

// A repeatable omission is distinct from a content hash. Always try the
// read again, even if the file stamp and the failure marker are unchanged.
export const UNREADABLE_PREFIX = "unreadable:";

type Snapshot =
  | { kind: "read"; text: string; version: string }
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
    return { kind: "read", text: file.value, version: sha256Hex(`${before}\0${file.value}`) };
  } catch (e) {
    return { kind: "failed", reason: e instanceof Error ? e.message : String(e), version: null };
  }
}
