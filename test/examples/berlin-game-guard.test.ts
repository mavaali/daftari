import { beforeEach, describe, expect, it } from "vitest";
import {
  admit,
  CLOSED,
  clientAddress,
  guessLocked,
  isDisabled,
  noteWrongGuess,
  playerKey,
  readAccess,
  readHistory,
  readLimits,
  resetCounters,
  sameOrigin,
} from "../../examples/berlin-bureau-game/app/lib/guard";

const limits = readLimits({});
const now = 1_800_000_000_000;
const headers = (init: Record<string, string>) => new Headers(init);

describe("berlin game guard", () => {
  beforeEach(resetCounters);

  it("reads limits from the environment and ignores invalid values", () => {
    expect(limits).toEqual({
      perMinute: 8,
      perDay: 60,
      globalPerDay: 400,
      guessesPerMinute: 5,
      guessesPerDay: 30,
      maxTurns: 80,
      maxBodyBytes: 200_000,
    });
    const custom = readLimits({
      GM_RATE_PER_MINUTE: "3",
      GM_RATE_PER_DAY: "-1",
      GM_MAX_TURNS: "abc",
    });
    expect(custom.perMinute).toBe(3);
    expect(custom.perDay).toBe(60);
    expect(custom.maxTurns).toBe(80);
    expect(isDisabled({ GM_DISABLED: "1" })).toBe(true);
    expect(isDisabled({})).toBe(false);
  });

  it("limits one address per minute and lets the next minute through", () => {
    for (let i = 0; i < limits.perMinute; i++) expect(admit("a", now, limits).ok).toBe(true);
    expect(admit("a", now + 1000, limits)).toMatchObject({ ok: false, status: 429 });
    expect(admit("b", now, limits).ok).toBe(true);
    expect(admit("a", now + 60_000, limits).ok).toBe(true);
  });

  it("limits one address per day and lets the next day through", () => {
    const daily = { ...limits, perMinute: 1000, perDay: 5 };
    for (let i = 0; i < 5; i++) expect(admit("a", now + i, daily).ok).toBe(true);
    expect(admit("a", now + 10, daily)).toMatchObject({ ok: false, status: 429 });
    expect(admit("a", now + 86_400_000, daily).ok).toBe(true);
  });

  it("closes the instance at the global limit without counting refusals", () => {
    const tight = { ...limits, perMinute: 1, globalPerDay: 2 };
    expect(admit("a", now, tight).ok).toBe(true);
    for (let i = 0; i < 20; i++) expect(admit("a", now, tight).ok).toBe(false);
    expect(admit("b", now, tight).ok).toBe(true);
    expect(admit("c", now, tight)).toEqual({ ok: false, status: 503, message: CLOSED });
  });

  it("keeps an active address's count when new addresses flood the table", () => {
    const open = { ...limits, perMinute: 2, globalPerDay: 1e9 };
    expect(admit("busy", now, open).ok).toBe(true);
    for (let i = 0; i < 4998; i++) admit(`filler-${i}`, now, open);
    // Seen again, so it is now the most recently seen entry.
    expect(admit("busy", now, open).ok).toBe(true);
    for (let i = 0; i < 2000; i++) admit(`flood-${i}`, now, open);
    expect(admit("busy", now, open)).toMatchObject({ ok: false, status: 429 });
  });

  it("lets nobody play until a code is configured, then only listed codes", () => {
    const none = readAccess({});
    expect(none).toEqual({ mode: "invite", codes: new Set() });
    expect(playerKey(headers({ "x-invite-code": "" }), none)).toBeNull();
    expect(playerKey(headers({}), none)).toBeNull();

    const access = readAccess({ GM_INVITE_CODES: " wren , sparrow,," });
    expect(playerKey(headers({ "x-invite-code": "wren" }), access)).toBe("invite:wren");
    expect(playerKey(headers({ "x-invite-code": " sparrow " }), access)).toBe("invite:sparrow");
    expect(playerKey(headers({ "x-invite-code": "magpie" }), access)).toBeNull();
    expect(playerKey(headers({}), access)).toBeNull();
  });

  it("locks an address out after too many wrong codes, then lets it back", () => {
    expect(guessLocked("a", now, limits)).toBe(false);
    for (let i = 0; i < limits.guessesPerMinute; i++) noteWrongGuess("a", now);
    expect(guessLocked("a", now, limits)).toBe(true);
    expect(guessLocked("b", now, limits)).toBe(false);
    expect(guessLocked("a", now + 60_000, limits)).toBe(false);

    // Slow guessing still runs into the daily limit.
    resetCounters();
    for (let i = 0; i < limits.guessesPerDay; i++) noteWrongGuess("a", now + i * 60_000);
    expect(guessLocked("a", now + limits.guessesPerDay * 60_000, limits)).toBe(true);
    expect(guessLocked("a", now + 86_400_000, limits)).toBe(false);
  });

  it("counts an invited player by code, whatever address they come from", () => {
    const access = readAccess({ GM_INVITE_CODES: "wren" });
    const tight = { ...limits, perMinute: 2 };
    const from = (ip: string) => headers({ "x-invite-code": "wren", "x-real-ip": ip });
    for (const ip of ["1.1.1.1", "2.2.2.2"]) {
      expect(admit(playerKey(from(ip), access) as string, now, tight).ok).toBe(true);
    }
    expect(admit(playerKey(from("3.3.3.3"), access) as string, now, tight)).toMatchObject({
      ok: false,
      status: 429,
    });
  });

  it("plays open only when GM_OPEN is set, keyed by address", () => {
    const open = readAccess({ GM_OPEN: "1", GM_INVITE_CODES: "wren" });
    expect(open).toEqual({ mode: "open" });
    expect(playerKey(headers({ "x-real-ip": "1.2.3.4" }), open)).toBe("address:1.2.3.4");
  });

  it("takes the address from proxy-set headers, never the caller's left-most entry", () => {
    expect(clientAddress(headers({ "x-forwarded-for": "6.6.6.6, 1.2.3.4" }))).toBe("1.2.3.4");
    expect(clientAddress(headers({ "x-forwarded-for": "6.6.6.6", "x-real-ip": "1.2.3.4" }))).toBe(
      "1.2.3.4",
    );
    expect(
      clientAddress(
        headers({
          "x-forwarded-for": "6.6.6.6",
          "x-real-ip": "9.9.9.9",
          "x-vercel-forwarded-for": "1.2.3.4",
        }),
      ),
    ).toBe("1.2.3.4");
    expect(clientAddress(headers({}))).toBe("unknown");
  });

  it("accepts only an Origin that matches the host", () => {
    expect(sameOrigin(headers({ origin: "https://game.example", host: "game.example" }))).toBe(
      true,
    );
    expect(sameOrigin(headers({ origin: "http://localhost:3000", host: "localhost:3000" }))).toBe(
      true,
    );
    expect(sameOrigin(headers({ origin: "https://evil.example", host: "game.example" }))).toBe(
      false,
    );
    expect(sameOrigin(headers({ host: "game.example" }))).toBe(false);
    expect(sameOrigin(headers({ origin: "not a url", host: "game.example" }))).toBe(false);
    expect(
      sameOrigin(
        headers({
          origin: "https://game.example",
          host: "internal:3000",
          "x-forwarded-host": "game.example, edge.internal",
        }),
      ),
    ).toBe(true);
  });

  it("reads a well-formed history and rejects every other body", () => {
    const user = { role: "user", content: "hi" };
    const gm = { role: "assistant", content: "" };
    expect(readHistory({ messages: [user] })).toEqual([user]);
    expect(readHistory({ messages: [user, gm, user] })).toHaveLength(3);
    for (const body of [
      null,
      "x",
      [],
      {},
      { messages: "x" },
      { messages: [] },
      { messages: [null] },
      { messages: [{ role: "system", content: "x" }] },
      { messages: [{ role: "user", content: 1 }] },
      { messages: [user, gm] },
    ]) {
      expect(readHistory(body)).toBeNull();
    }
  });
});
