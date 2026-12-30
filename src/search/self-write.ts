// A self-write marker suppresses one notification for the bytes already
// indexed by the writer. An external save or unlink can share the debounce
// window and must still reach the indexer.

import { resolve } from "node:path";
import { readFile } from "../storage/local.js";
import { sha256Hex } from "../utils/hash.js";
import { fileStamp } from "./file-version.js";

const SELF_WRITE_TTL_MS = 1_000;
interface Marker {
  expiresAt: number;
  stamp: string | null;
  hash?: string;
}
const pending = new Map<string, Marker>();

function purgeExpired(now: number): void {
  for (const [key, marker] of pending) {
    if (marker.expiresAt <= now) pending.delete(key);
  }
}

export function noteSelfWrite(absPath: string, text?: string): void {
  const now = Date.now();
  purgeExpired(now);
  const key = resolve(absPath);
  try {
    pending.set(key, {
      stamp: fileStamp(key),
      expiresAt: now + SELF_WRITE_TTL_MS,
      hash: text === undefined ? undefined : sha256Hex(text),
    });
  } catch {
    // Suppression is optional. If we cannot verify the save, reindex it.
    pending.delete(key);
  }
}

export async function consumeSelfWrite(absPath: string): Promise<boolean> {
  purgeExpired(Date.now());
  const key = resolve(absPath);
  const marker = pending.get(key);
  if (!marker) return false;
  pending.delete(key);
  try {
    if (marker.stamp !== fileStamp(key)) return false;
    if (marker.hash === undefined) return true;
    const current = await readFile(key);
    return (
      current.ok && marker.hash === sha256Hex(current.value) && marker.stamp === fileStamp(key)
    );
  } catch {
    return false;
  }
}

export function resetSelfWriteState(): void {
  pending.clear();
}
