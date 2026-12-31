// Supersession pure pieces: ordering two docs in time, and parsing the verdict.

import { describe, expect, it } from "vitest";
import {
  type DocTime,
  orderInTime,
  parseReplacementVerdict,
} from "../../src/consolidate/supersession.js";

const t = (o: Partial<DocTime>): DocTime => ({
  validFrom: null,
  saidAt: null,
  created: "2026-06-01",
  ...o,
});

describe("orderInTime", () => {
  it("orders by valid_from over created when both author it", () => {
    const a = t({ validFrom: "2026-04-10", created: "2026-04-10" });
    const b = t({ validFrom: "2026-03-01", created: "2026-05-01" });
    expect(orderInTime(a, b)).toBe("b-older");
    expect(orderInTime(b, a)).toBe("a-older");
  });

  it("orders distilled docs that share an ingest day by said_at", () => {
    expect(
      orderInTime(t({ saidAt: "2026-01-02T10:00:00Z" }), t({ saidAt: "2026-01-02T18:00:00Z" })),
    ).toBe("a-older");
  });

  it("falls back to created when neither doc authors a world time", () => {
    expect(orderInTime(t({ created: "2026-01-01" }), t({ created: "2026-01-19" }))).toBe("a-older");
  });

  it("never compares one doc's world time with another's ingest day", () => {
    // Review finding 1: this used to say the undated doc supersedes the 2024 one.
    expect(orderInTime(t({ validFrom: "2024-01-01" }), t({ created: "2026-10-26" }))).toBe(
      "incomparable",
    );
    // An old chat distilled today must not outrank a note written last month.
    expect(
      orderInTime(
        t({ saidAt: "2024-01-01T00:00:00Z", created: "2026-12-30" }),
        t({ created: "2026-11-30" }),
      ),
    ).toBe("incomparable");
    expect(orderInTime(t({ validFrom: "2026-01-01" }), t({ saidAt: "2026-02-01" }))).toBe(
      "incomparable",
    );
  });

  it("ties on the same day, including a bare date against a time that day", () => {
    expect(orderInTime(t({}), t({}))).toBe("tie");
    expect(orderInTime(t({ saidAt: "2026-01-02" }), t({ saidAt: "2026-01-02T18:00:00Z" }))).toBe(
      "tie",
    );
  });

  it("compares instants across offsets, not strings", () => {
    expect(
      orderInTime(
        t({ saidAt: "2026-01-02T23:00:00-08:00" }),
        t({ saidAt: "2026-01-03T01:00:00Z" }),
      ),
    ).toBe("b-older");
  });

  it("treats malformed dates as incomparable", () => {
    expect(orderInTime(t({ created: "2026-3-5" }), t({}))).toBe("incomparable");
    expect(orderInTime(t({ created: "2026-13-45" }), t({}))).toBe("incomparable");
  });
});

describe("parseReplacementVerdict", () => {
  it("accepts a boolean verdict with a reason and rejects anything else", () => {
    expect(parseReplacementVerdict({ replaces: true, reason: "7:00 became 6:30" }).ok).toBe(true);
    expect(parseReplacementVerdict({ replaces: "true", reason: "x" }).ok).toBe(false);
    expect(parseReplacementVerdict({ replaces: true, reason: " " }).ok).toBe(false);
    expect(parseReplacementVerdict(null).ok).toBe(false);
  });
});
