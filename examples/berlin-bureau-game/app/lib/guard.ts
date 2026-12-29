// Spend guardrails for the hosted game master. Every admitted request costs
// money on the operator's OpenRouter key, so the route asks here first.
//
// The counters live in this server instance's memory. On a serverless host
// each instance counts on its own and forgets on a cold start, so these limits
// slow abuse down; they do not bound spend. The bound is the credit limit set
// on the OpenRouter key itself. See the README.

export type Limits = {
  /** Requests one player may make per minute. */
  perMinute: number;
  /** Requests one player may make per UTC day. */
  perDay: number;
  /** Requests this instance will serve per UTC day, across all players. */
  globalPerDay: number;
  /** Wrong invitation codes one address may send per minute. */
  guessesPerMinute: number;
  /** Wrong invitation codes one address may send per UTC day. */
  guessesPerDay: number;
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
  perDay: 60,
  globalPerDay: 400,
  guessesPerMinute: 5,
  guessesPerDay: 30,
  maxTurns: 80,
  maxBodyBytes: 200_000,
};

const MINUTE = 60_000;
const DAY = 86_400_000;
const MAX_TRACKED = 5000;

const seen = new Map<string, Count>();
const guesses = new Map<string, Count>();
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
    guessesPerMinute: positiveInt(env.GM_GUESS_PER_MINUTE, DEFAULTS.guessesPerMinute),
    guessesPerDay: positiveInt(env.GM_GUESS_PER_DAY, DEFAULTS.guessesPerDay),
    maxTurns: positiveInt(env.GM_MAX_TURNS, DEFAULTS.maxTurns),
    maxBodyBytes: positiveInt(env.GM_MAX_BODY_BYTES, DEFAULTS.maxBodyBytes),
  };
}

export const UNINVITED = "That invitation code is not recognised.";
export const LOCKED = "Too many wrong codes from this network. Try again later.";

/**
 * How the game decides who may play.
 * - `invite`: only requests carrying one of these codes. The default: with no
 *   codes configured the set is empty and nobody can play, so a deploy that
 *   forgot its settings spends nothing.
 * - `open`: anyone, limited per address. Only when GM_OPEN is set on purpose.
 */
export type Access = { mode: "open" } | { mode: "invite"; codes: Set<string> };

export function readAccess(env: Env): Access {
  if (env.GM_OPEN === "1" || env.GM_OPEN === "true") return { mode: "open" };
  const codes = (env.GM_INVITE_CODES ?? "")
    .split(",")
    .map((code) => code.trim())
    .filter((code) => code.length > 0);
  return { mode: "invite", codes: new Set(codes) };
}

/**
 * Who to count this request against, or null when the caller may not play.
 * An invited player is counted by code, so the daily limit is a budget per
 * invitation whatever network they play from.
 */
export function playerKey(headers: Headers, access: Access): string | null {
  if (access.mode === "open") return `address:${clientAddress(headers)}`;
  const code = headers.get("x-invite-code")?.trim() ?? "";
  return access.codes.has(code) ? `invite:${code}` : null;
}

export function isDisabled(env: Env): boolean {
  return env.GM_DISABLED === "1" || env.GM_DISABLED === "true";
}

export type Msg = { role: "user" | "assistant"; content: string };

/**
 * The caller's address, for rate limiting.
 *
 * Assumes the app runs behind a proxy that sets these headers itself. A caller
 * can put anything in the left of `x-forwarded-for`, so that entry is never
 * used: it would hand out a fresh counter per request. Order of trust:
 * `x-vercel-forwarded-for` (set by Vercel, not forwardable by callers), then
 * `x-real-ip`, then the right-most `x-forwarded-for` entry, which is the one
 * the nearest proxy appended. With no proxy in front, every caller shares the
 * "unknown" counter.
 */
export function clientAddress(headers: Headers): string {
  const first = (name: string) => headers.get(name)?.split(",")[0]?.trim();
  const last = headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  return first("x-vercel-forwarded-for") || first("x-real-ip") || last || "unknown";
}

/**
 * True when the request says it came from this site's own pages.
 *
 * This is a filter for browsers, not an abuse control: it stops another site's
 * page from spending the operator's key through a visitor's browser, because a
 * browser sets Origin itself. A script can send any Origin and Host it likes.
 * Requests with no Origin (curl, server-to-server) are refused.
 */
export function sameOrigin(headers: Headers): boolean {
  const origin = headers.get("origin");
  if (!origin) return false;
  let host: string;
  try {
    host = new URL(origin).host;
  } catch {
    return false;
  }
  // Behind several proxies x-forwarded-host can be a list; the first entry is
  // the host the browser asked for.
  const forwarded = headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  return host === forwarded || host === headers.get("host");
}

/**
 * The chat history from a parsed request body, or null when the body is not
 * `{ messages: [{ role, content }] }` ending in a user message.
 */
export function readHistory(body: unknown): Msg[] | null {
  if (typeof body !== "object" || body === null) return null;
  const messages = (body as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return null;
  const history: Msg[] = [];
  for (const m of messages) {
    if (typeof m !== "object" || m === null) return null;
    const { role, content } = m as { role?: unknown; content?: unknown };
    if ((role !== "user" && role !== "assistant") || typeof content !== "string") return null;
    history.push({ role, content });
  }
  return history.at(-1)?.role === "user" ? history : null;
}

/** Count one request from `address` (a player key) at time `now` and say whether to serve it. */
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
    return {
      ok: false,
      status: 429,
      message: "You've reached today's limit for this case. Come back tomorrow.",
    };
  }
  if (count.inMinute >= limits.perMinute) {
    return { ok: false, status: 429, message: "Slow down, analyst. Try again in a minute." };
  }

  count.inMinute += 1;
  count.inDay += 1;
  total.count += 1;
  // Delete before set so the Map's order is least recently seen first.
  if (prior) seen.delete(address);
  else if (seen.size >= MAX_TRACKED) prune(seen, day);
  seen.set(address, count);
  return { ok: true };
}

// Drop entries not seen today; if the map is still full, drop the least
// recently seen, so a flood of new addresses cannot evict an active one first.
function prune(map: Map<string, Count>, day: number): void {
  for (const [key, count] of map) if (count.day !== day) map.delete(key);
  for (const key of map.keys()) {
    if (map.size < MAX_TRACKED) break;
    map.delete(key);
  }
}

/**
 * True when `address` has sent too many wrong invitation codes. Checked before
 * the code is looked at, so a caller over the limit learns nothing from further
 * guesses, right or wrong. Without this, short codes could be enumerated at no
 * cost and the first hit would spend the operator's key.
 */
export function guessLocked(address: string, now: number, limits: Limits): boolean {
  const prior = guesses.get(address);
  if (!prior) return false;
  const inMinute = prior.minute === Math.floor(now / MINUTE) ? prior.inMinute : 0;
  const inDay = prior.day === Math.floor(now / DAY) ? prior.inDay : 0;
  return inMinute >= limits.guessesPerMinute || inDay >= limits.guessesPerDay;
}

/** Record one wrong invitation code from `address`. */
export function noteWrongGuess(address: string, now: number): void {
  const minute = Math.floor(now / MINUTE);
  const day = Math.floor(now / DAY);
  const prior = guesses.get(address);
  const count: Count = {
    minute,
    inMinute: (prior?.minute === minute ? prior.inMinute : 0) + 1,
    day,
    inDay: (prior?.day === day ? prior.inDay : 0) + 1,
  };
  if (prior) guesses.delete(address);
  else if (guesses.size >= MAX_TRACKED) prune(guesses, day);
  guesses.set(address, count);
}

/** Forget every counter. For tests. */
export function resetCounters(): void {
  seen.clear();
  guesses.clear();
  total = { day: 0, count: 0 };
}
