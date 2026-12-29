// Spend guardrails for the hosted game master. Every admitted request costs
// money on the operator's OpenRouter key, so the route asks here first.
//
// The counters live in this server instance's memory. On a serverless host
// each instance counts on its own and forgets on a cold start, so these limits
// slow abuse down; they do not bound spend. The bound is the credit limit set
// on the OpenRouter key itself. See the README.

export type Limits = {
  /** Requests one address may make per minute. */
  perMinute: number;
  /** Requests one address may make per UTC day. */
  perDay: number;
  /** Requests this instance will serve per UTC day, across all addresses. */
  globalPerDay: number;
  /** Messages allowed in one game before the player must start over. */
  maxTurns: number;
  /** Largest request body accepted, in bytes. */
  maxBodyBytes: number;
};

export type Verdict = { ok: true } | { ok: false; status: number; message: string };

type Env = Record<string, string | undefined>;
type Count = { minute: number; inMinute: number; day: number; inDay: number };

export const CLOSED = "The Bureau is closed for the day. Come back tomorrow.";

const DEFAULTS: Limits = {
  perMinute: 8,
  perDay: 120,
  globalPerDay: 3000,
  maxTurns: 80,
  maxBodyBytes: 200_000,
};

const MINUTE = 60_000;
const DAY = 86_400_000;
const MAX_TRACKED = 5000;

const seen = new Map<string, Count>();
let total = { day: 0, count: 0 };

function positiveInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function readLimits(env: Env): Limits {
  return {
    perMinute: positiveInt(env.GM_RATE_PER_MINUTE, DEFAULTS.perMinute),
    perDay: positiveInt(env.GM_RATE_PER_DAY, DEFAULTS.perDay),
    globalPerDay: positiveInt(env.GM_GLOBAL_PER_DAY, DEFAULTS.globalPerDay),
    maxTurns: positiveInt(env.GM_MAX_TURNS, DEFAULTS.maxTurns),
    maxBodyBytes: positiveInt(env.GM_MAX_BODY_BYTES, DEFAULTS.maxBodyBytes),
  };
}

export function isDisabled(env: Env): boolean {
  return env.GM_DISABLED === "1" || env.GM_DISABLED === "true";
}

/** The caller's address as the host's proxy reports it. */
export function clientAddress(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || headers.get("x-real-ip") || "unknown";
}

/**
 * True when a browser sent the request from this site's own pages. Requests
 * with no Origin header (curl, server-to-server) are refused: the game has no
 * other legitimate caller.
 */
export function sameOrigin(headers: Headers): boolean {
  const origin = headers.get("origin");
  const host = headers.get("x-forwarded-host") ?? headers.get("host");
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/** Count one request from `address` at time `now` and say whether to serve it. */
export function admit(address: string, now: number, limits: Limits): Verdict {
  const minute = Math.floor(now / MINUTE);
  const day = Math.floor(now / DAY);

  if (total.day !== day) total = { day, count: 0 };
  if (total.count >= limits.globalPerDay) return { ok: false, status: 503, message: CLOSED };

  const prior = seen.get(address);
  const count: Count = {
    minute,
    inMinute: prior?.minute === minute ? prior.inMinute : 0,
    day,
    inDay: prior?.day === day ? prior.inDay : 0,
  };
  if (count.inDay >= limits.perDay) {
    return { ok: false, status: 429, message: "You've reached today's limit for this case. Come back tomorrow." };
  }
  if (count.inMinute >= limits.perMinute) {
    return { ok: false, status: 429, message: "Slow down, analyst. Try again in a minute." };
  }

  count.inMinute += 1;
  count.inDay += 1;
  total.count += 1;
  if (!prior && seen.size >= MAX_TRACKED) prune(day);
  seen.set(address, count);
  return { ok: true };
}

// Drop addresses not seen today; if the map is still full, drop the oldest.
function prune(day: number): void {
  for (const [address, count] of seen) if (count.day !== day) seen.delete(address);
  for (const address of seen.keys()) {
    if (seen.size < MAX_TRACKED) break;
    seen.delete(address);
  }
}

/** Forget every counter. For tests. */
export function resetCounters(): void {
  seen.clear();
  total = { day: 0, count: 0 };
}
