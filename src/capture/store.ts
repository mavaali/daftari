// src/capture/store.ts
//
// Files shared by whoever ends a session (queue), the capture worker, and the
// server that later lands the results (inbox). They live outside the vault, so
// the worker never needs the vault's process lock.
//
//   queue/<id>.json     one ended session waiting to be read
//   inbox/<id>-<n>.json claims extracted from a session, starting at message n
//   rejected/           files that did not parse, moved aside
//   state.json          how far each session was captured; calls used per day
//   status.json         outcome of the last run
//   worker.lock         held while a worker runs
//
// Nothing here holds transcript text: queue entries carry a path, inbox entries
// carry extracted claims.

import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtractedClaim } from "../distill/extract.js";
import { sha256Hex } from "../utils/hash.js";
import { realpathConfined } from "../utils/realpath-confine.js";

export interface QueueEntry {
  session_id: string;
  transcript_path: string;
  vault: string;
  queued_at: string;
}

export interface InboxEntry {
  version: 1;
  session_id: string;
  vault: string;
  run_id: string;
  captured_at: string;
  /** Index of the first and one past the last transcript message covered. */
  from_message: number;
  to_message: number;
  claims: ExtractedClaim[];
}

export interface SessionState {
  /** Messages already captured; a resumed session continues from here. */
  messages: number;
  /** Days (UTC) on which the next part failed. Cleared when it succeeds. */
  failed_days: string[];
  /** End of the part `failed_days` counts; a part that grew starts again. */
  failed_end?: number;
  /** Message ranges given up on, as [first, one past the last]. */
  skipped?: Array<[number, number]>;
}

export interface CaptureState {
  sessions: Record<string, SessionState>;
  /** The UTC day `calls` counts, so yesterday's total resets by itself. */
  day: string;
  calls: number;
}

export interface CaptureLock {
  /** Keep the lock fresh. False when another worker has taken it over. */
  renew: () => boolean;
  release: () => void;
}

const LOCK_STALE_MS = 2 * 60 * 60 * 1000;

/** File-name id for a session. Hashed, so an id can never name a path. */
export function captureId(sessionId: string, vault: string): string {
  return sha256Hex(`${sessionId}\u0000${vault}`).slice(0, 32);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseQueueEntry(value: unknown): QueueEntry | null {
  if (!isRecord(value)) return null;
  const { session_id, transcript_path, vault, queued_at } = value;
  for (const field of [session_id, transcript_path, vault, queued_at]) {
    if (typeof field !== "string" || field.length === 0) return null;
  }
  return { session_id, transcript_path, vault, queued_at } as QueueEntry;
}

function parseInboxEntry(value: unknown): InboxEntry | null {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.claims)) return null;
  for (const field of [value.session_id, value.vault, value.run_id, value.captured_at]) {
    if (typeof field !== "string" || field.length === 0) return null;
  }
  for (const claim of value.claims) {
    if (!isRecord(claim) || !isRecord(claim.proposed_frontmatter)) return null;
    const { statement, claim_key, said_at } = claim;
    if (typeof statement !== "string" || statement.trim() === "") return null;
    if (typeof claim_key !== "string" || typeof claim.proposed_frontmatter.title !== "string") {
      return null;
    }
    if (said_at !== undefined && typeof said_at !== "string") return null;
  }
  return value as unknown as InboxEntry;
}

function parseState(value: unknown): CaptureState | null {
  if (!isRecord(value) || !isRecord(value.sessions)) return null;
  if (typeof value.day !== "string" || !Number.isInteger(value.calls)) return null;
  for (const s of Object.values(value.sessions)) {
    if (!isRecord(s) || !Number.isInteger(s.messages) || !Array.isArray(s.failed_days)) return null;
  }
  return value as unknown as CaptureState;
}

function lockIsLive(path: string): boolean {
  try {
    if (Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS) return false;
    const pid = Number.parseInt(readFileSync(path, "utf-8"), 10);
    // Empty: another worker has created it and not yet written its id.
    if (!Number.isInteger(pid) || pid <= 0) return true;
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether `dir`, which may not exist yet, is the vault or inside it. */
export function isInsideVault(dir: string, vault: string): boolean {
  const from = realpathConfined(resolve(vault));
  const to = realpathConfined(resolve(dir));
  if (from === null || to === null) return true; // cannot tell, so refuse
  const rel = relative(from, to);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Whether `dir` is any vault, or inside one. A bare `.daftari` does not count:
 * Daftari also keeps per-user files in ~/.daftari.
 */
export function isInsideAnyVault(dir: string): boolean {
  let at = realpathConfined(resolve(dir));
  if (at === null) return true; // cannot tell, so refuse
  for (;;) {
    const meta = join(at, ".daftari");
    if (existsSync(join(meta, "config.yaml")) || existsSync(join(meta, "index.db"))) return true;
    const parent = dirname(at);
    if (parent === at) return false;
    at = parent;
  }
}

/** Open the capture folder at `dir`, creating it if needed. */
export function openCaptureStore(dir: string) {
  for (const sub of ["", "queue", "inbox", "rejected"]) {
    const path = join(dir, sub);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, 0o700); // mkdir leaves an existing directory's mode alone
  }

  // Temp file then rename: a reader never sees a partial file by its real name.
  function writeJson(path: string, value: unknown): void {
    const tmp = join(dir, `.tmp-${randomUUID()}`);
    try {
      writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, path);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  }

  function enqueue(entry: QueueEntry): void {
    const name = `${captureId(entry.session_id, entry.vault)}.json`;
    writeJson(join(dir, "queue", name), entry);
  }

  /** Waiting sessions, oldest first. Unreadable files are moved to rejected/. */
  function readQueue(): { entries: QueueEntry[]; rejected: number } {
    const entries: QueueEntry[] = [];
    let rejected = 0;
    for (const name of readdirSync(join(dir, "queue"))) {
      if (!name.endsWith(".json")) continue;
      const path = join(dir, "queue", name);
      let entry: QueueEntry | null = null;
      try {
        entry = parseQueueEntry(JSON.parse(readFileSync(path, "utf-8")));
      } catch {
        // fall through to rejected
      }
      if (entry !== null) {
        entries.push(entry);
      } else {
        renameSync(path, join(dir, "rejected", name));
        rejected++;
      }
    }
    entries.sort((a, b) => a.queued_at.localeCompare(b.queued_at));
    return { entries, rejected };
  }

  /** Remove a handled entry, unless the session was queued again meanwhile. */
  function dequeue(entry: QueueEntry): void {
    const path = join(dir, "queue", `${captureId(entry.session_id, entry.vault)}.json`);
    try {
      const current = parseQueueEntry(JSON.parse(readFileSync(path, "utf-8")));
      if (current?.queued_at === entry.queued_at) rmSync(path);
    } catch {
      // already gone, or replaced by something the next run will reject
    }
  }

  /** Named by session and start message, so redoing the same part overwrites it. */
  function writeInbox(entry: InboxEntry): void {
    const name = `${captureId(entry.session_id, entry.vault)}-${entry.from_message}.json`;
    writeJson(join(dir, "inbox", name), entry);
  }

  /** Captured claims for `vault`, oldest first. Unreadable files are moved aside. */
  function readInbox(vault: string): {
    entries: Array<{ name: string; entry: InboxEntry }>;
    rejected: number;
  } {
    const wanted = realpathSync(vault);
    const entries: Array<{ name: string; entry: InboxEntry }> = [];
    let rejected = 0;
    for (const name of readdirSync(join(dir, "inbox"))) {
      if (!name.endsWith(".json")) continue;
      const path = join(dir, "inbox", name);
      let entry: InboxEntry | null = null;
      try {
        entry = parseInboxEntry(JSON.parse(readFileSync(path, "utf-8")));
      } catch (e) {
        // Another vault's server shares this folder and may have just removed it.
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
        // fall through to rejected
      }
      if (entry === null) {
        renameSync(path, join(dir, "rejected", name));
        rejected++;
      } else if (entry.vault === wanted) {
        entries.push({ name, entry });
      }
    }
    entries.sort((a, b) => a.entry.captured_at.localeCompare(b.entry.captured_at));
    return { entries, rejected };
  }

  /** Remove a saved file, unless a worker has replaced it since it was read. */
  function removeInbox(name: string, saved: InboxEntry): void {
    const path = join(dir, "inbox", name);
    try {
      const current = parseInboxEntry(JSON.parse(readFileSync(path, "utf-8")));
      if (current?.run_id === saved.run_id && current.captured_at === saved.captured_at) {
        rmSync(path);
      }
    } catch {
      // already gone, or replaced by something the next start will reject
    }
  }

  /** Throws on a damaged file: guessing would re-capture every session. */
  function readState(today: string): CaptureState {
    const path = join(dir, "state.json");
    if (!existsSync(path)) return { sessions: {}, day: today, calls: 0 };
    let state: CaptureState | null = null;
    try {
      state = parseState(JSON.parse(readFileSync(path, "utf-8")));
    } catch {
      // reported below
    }
    if (state === null) throw new Error(`capture state is unreadable: ${path}`);
    return state.day === today ? state : { ...state, day: today, calls: 0 };
  }

  function writeState(state: CaptureState): void {
    writeJson(join(dir, "state.json"), state);
  }

  function writeStatus(status: unknown): void {
    writeJson(join(dir, "status.json"), status);
  }

  /**
   * Take the single-worker lock; null when a live worker holds it. A lock whose
   * process is gone, or that was not renewed for two hours, is taken over. The
   * holder must renew before each step and stop once that fails: two workers
   * saving progress would overwrite each other.
   */
  function lock(): CaptureLock | null {
    const path = join(dir, "worker.lock");
    const token = `${process.pid} ${randomUUID()}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(path, token, { flag: "wx", mode: 0o600 });
        const held = () => {
          try {
            return readFileSync(path, "utf-8") === token;
          } catch {
            return false; // gone, or replaced by something unreadable
          }
        };
        return {
          renew: () => {
            if (!held()) return false;
            utimesSync(path, new Date(), new Date());
            return true;
          },
          release: () => {
            if (held()) rmSync(path, { force: true });
          },
        };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        if (lockIsLive(path)) return null;
        rmSync(path, { force: true });
      }
    }
    return null;
  }

  return {
    dir,
    enqueue,
    readQueue,
    dequeue,
    writeInbox,
    readInbox,
    removeInbox,
    readState,
    writeState,
    writeStatus,
    lock,
  };
}

export type CaptureStore = ReturnType<typeof openCaptureStore>;
