// src/capture/worker.ts
//
// Turns queued sessions into inbox files. Reads only the vault's config (for
// the model settings), never its documents, index or process lock, so it can
// run while a session has the vault open.

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { ClaudeSessionAdapter } from "../distill/adapters/claude-session.js";
import type { NormalizedMessage } from "../distill/adapters/types.js";
import { CHUNK_WINDOW, type Chunk, chunkMessages } from "../distill/chunk.js";
import { type ExtractedClaim, extractClaims, resolveMaxClaims } from "../distill/extract.js";
import { type ResolvedDistill, resolveDistillClient } from "../distill/index.js";
import type { Result } from "../frontmatter/types.js";
import { CAPTURE_SYSTEM } from "./prompt.js";
import { type ScreenResult, screenSecrets } from "./secret-screen.js";
import {
  type CaptureLock,
  type CaptureState,
  type CaptureStore,
  captureId,
  isInsideVault,
  type QueueEntry,
  type SessionState,
} from "./store.js";

/** Different days the model may answer one part unusably before it is skipped. */
export const MAX_FAILED_DAYS = 3;

export type Outcome =
  | "captured" // read to the end
  | "waiting" // still queued: daily limit, model failure or missing setup
  | "failed"; // dropped, or finished with parts missing

export interface SessionReport {
  session_id: string;
  outcome: Outcome;
  claims: number;
  /** Secrets replaced before the model saw the text. */
  redacted: number;
  reason?: string;
}

export interface CaptureStatus {
  finished_at: string;
  sessions: SessionReport[];
  /** Queue files that did not parse. */
  rejected: number;
  calls_today: number;
}

export interface WorkerDeps {
  resolveClient: (vault: string) => Result<ResolvedDistill, Error>;
  screen: (text: string) => Result<ScreenResult, Error>;
  now: () => Date;
}

const DEFAULT_DEPS: WorkerDeps = {
  resolveClient: resolveDistillClient,
  screen: screenSecrets,
  now: () => new Date(),
};

type SessionResult = SessionReport & { keep: boolean; modelDown?: boolean };

/** Process the queue once. Returns null when another worker is running or took over. */
export async function runCapture(
  store: CaptureStore,
  overrides: Partial<WorkerDeps> = {},
): Promise<CaptureStatus | null> {
  const deps = { ...DEFAULT_DEPS, ...overrides };
  const lock = store.lock();
  if (lock === null) return null;
  try {
    const today = deps.now().toISOString().slice(0, 10);
    const state = store.readState(today);
    const { entries, rejected } = store.readQueue();
    const sessions: SessionReport[] = [];
    let downInARow = 0;
    for (const entry of entries) {
      if (downInARow >= 2) {
        sessions.push(report(entry, "waiting", "the model is not responding"));
        continue;
      }
      let result: SessionResult | null;
      try {
        result = await captureSession(store, state, entry, today, deps, lock);
      } catch {
        // Fixed text: an error raised here could quote the transcript.
        result = { ...report(entry, "waiting", "unexpected error"), keep: true };
      }
      if (result === null || !lock.renew()) return null;
      const { keep, modelDown, ...sessionReport } = result;
      store.writeState(state);
      if (!keep) store.dequeue(entry);
      downInARow = modelDown ? downInARow + 1 : 0;
      sessions.push(sessionReport);
    }
    const status: CaptureStatus = {
      finished_at: deps.now().toISOString(),
      sessions,
      rejected,
      calls_today: state.calls,
    };
    store.writeStatus(status);
    return status;
  } finally {
    lock.release();
  }
}

function report(entry: QueueEntry, outcome: Outcome, reason?: string): SessionReport {
  return {
    session_id: entry.session_id,
    outcome,
    claims: 0,
    redacted: 0,
    ...(reason !== undefined ? { reason } : {}),
  };
}

async function captureSession(
  store: CaptureStore,
  state: CaptureState,
  entry: QueueEntry,
  today: string,
  deps: WorkerDeps,
  lock: CaptureLock,
): Promise<SessionResult | null> {
  if (!existsSync(entry.transcript_path)) {
    return { ...report(entry, "failed", "transcript file is missing"), keep: false };
  }
  if (isInsideVault(store.dir, entry.vault)) {
    const reason = "the capture folder is inside the vault; move it out";
    return { ...report(entry, "waiting", reason), keep: true };
  }
  const resolved = deps.resolveClient(entry.vault);
  if (!resolved.ok) return { ...report(entry, "waiting", resolved.error.message), keep: true };
  const { client, config } = resolved.value;

  const id = captureId(entry.session_id, entry.vault);
  const session: SessionState = state.sessions[id] ?? { messages: 0, failed_days: [] };
  state.sessions[id] = session;
  const start = session.messages;

  const all = new ClaudeSessionAdapter().parse(readFileSync(entry.transcript_path, "utf-8"));
  const messages: NormalizedMessage[] = [];
  let redacted = 0;
  for (const message of all.slice(start)) {
    const screened = deps.screen(message.text);
    if (!screened.ok) {
      return { ...report(entry, "waiting", "secret screen failed; not captured"), keep: true };
    }
    redacted += total(screened.value);
    messages.push({ ...message, text: screened.value.text });
  }

  const claims: ExtractedClaim[] = [];
  const problems: string[] = [];
  const skipped: Array<[number, number]> = [];
  let cutParts = 0;
  let fullParts = 0;
  let secretClaims = 0;
  let stopped: string | undefined;
  let modelDown = false;
  let next = 0;
  let failedDays = [...session.failed_days];
  let failedEnd = session.failed_end;
  while (next < messages.length) {
    const chunk = nextPart(messages, next, config.inCallInputCap);
    if (state.calls >= config.maxLlmCalls) {
      stopped = "daily model-call limit reached";
      break;
    }
    if (!lock.renew()) return null;
    state.calls++;
    store.writeState(state); // before the call, so a killed run still counts it
    const maxClaims = resolveMaxClaims(config.maxClaims, 1);
    const outcome = await extractClaims([chunk], client, {
      model: config.model,
      maxClaims,
      inCallInputCap: config.inCallInputCap,
      system: CAPTURE_SYSTEM,
    });
    if (!lock.renew()) return null; // taken over during the call: save nothing
    const end = start + next + chunk.messages.length;
    const failure = outcome.chunkErrors[0];
    if (failure !== undefined) {
      if (!failure.answered) {
        // The model never read this part, so it does not count towards a skip.
        stopped = "the model could not be reached; will retry";
        modelDown = true;
        break;
      }
      if (failedEnd !== end) failedDays = [];
      failedEnd = end;
      if (!failedDays.includes(today)) failedDays.push(today);
      if (failedDays.length < MAX_FAILED_DAYS) {
        // The model's own message can quote the session, so it is not recorded.
        stopped = "the model's answer was unusable; will retry";
        break;
      }
      skipped.push([start + next, end]);
    } else if (chunk.text.length > config.inCallInputCap) {
      cutParts++;
    }
    if (outcome.claims.length >= maxClaims) fullParts++;
    for (const claim of outcome.claims) {
      const screened = deps.screen(claim.statement);
      // The key and title repeat the statement, so the whole claim goes.
      if (screened.ok && total(screened.value) === 0) claims.push(claim);
      else secretClaims++;
    }
    next += chunk.messages.length;
    failedDays = [];
  }

  if (claims.length > 0) {
    store.writeInbox({
      version: 1,
      session_id: entry.session_id,
      vault: entry.vault,
      run_id: `capture-${randomUUID()}`,
      captured_at: deps.now().toISOString(),
      from_message: start,
      to_message: start + next,
      claims,
    });
  }

  // Progress moves only once the claims are saved. If anything above throws, the
  // next run reads these messages again.
  session.messages = start + next;
  session.failed_days = failedDays;
  session.failed_end = failedEnd;
  if (skipped.length > 0) session.skipped = [...(session.skipped ?? []), ...skipped];

  if (stopped !== undefined) problems.push(stopped);
  if (skipped.length > 0)
    problems.push(`${skipped.length} part(s) skipped after repeated failures`);
  if (cutParts > 0) problems.push(`${cutParts} message(s) too long; only the start was read`);
  if (fullParts > 0)
    problems.push(`${fullParts} part(s) reached the claim limit; some may be lost`);
  if (secretClaims > 0) problems.push(`${secretClaims} claim(s) dropped by the secret screen`);
  const outcome: Outcome =
    stopped !== undefined ? "waiting" : skipped.length > 0 ? "failed" : "captured";
  return {
    ...report(entry, outcome, problems.length > 0 ? problems.join("; ") : undefined),
    claims: claims.length,
    redacted,
    keep: stopped !== undefined,
    modelDown,
  };
}

// The longest run of messages from `from` whose text fits one model call. A
// fixed window would lose its end: extraction cuts whatever exceeds the cap. A
// single message over the cap is still cut, and reported.
function nextPart(messages: NormalizedMessage[], from: number, inputCap: number): Chunk {
  for (let size = CHUNK_WINDOW; ; size--) {
    const [part] = chunkMessages(messages.slice(from, from + size), size) as [Chunk];
    if (part.text.length <= inputCap || size === 1) return part;
  }
}

function total(result: ScreenResult): number {
  return Object.values(result.found).reduce((sum, n) => sum + n, 0);
}
