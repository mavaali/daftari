// Paired fixture for #547. The protocol and labels live in
// docs/superpowers/specs/2026-12-28-decision-evidence-replay-protocol.md.
// Keep the comparison out of product code and every real vault.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DAFTARI_VERSION } from "../../src/version.js";
import { episodes, inspectEnrollment, observe } from "./decision-evidence-fixture.js";
import { compare, reasons, type Signals, summarize } from "./decision-evidence-score.js";

// The disposable vault has no repository. Avoid a process invocation per receipt.
vi.mock("../../src/utils/git.js", async (original) => ({
  ...(await original<typeof import("../../src/utils/git.js")>()),
  isGitRepo: async () => false,
}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

it("records comparable pre/post evidence for the 20 frozen Atlas episodes", async () => {
  const rows = [];
  expect(new Set(episodes).size).toBe(20);
  for (const id of episodes) {
    const row = await observe(id);
    expect(row.linked, id).toBe(true);
    expect(row.decisionChanged, id).toBe(false);
    rows.push(row);
  }
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  expect(byId.stable.revised).toBe(false);
  expect(byId.shorter.revised).toBe(true);
  expect(byId["shorter-pin"].revised).toBe(true);
  expect(byId.expiry).toMatchObject({ expired: true, revised: false });
  expect(byId.ttl.expired).toBe(false);
  expect(byId.replacement.superseded).toBe(true);
  expect(byId.proposed.newDisputes).toBe(0);
  expect(byId.approved.newDisputes).toBe(1);
  expect(byId.repeat.newDisputes).toBeGreaterThan(0);
  expect(byId.known.newDisputes).toBe(0);
  expect(byId.conflict).toMatchObject({ newDisputes: 1, revised: false });
  expect(byId.background).toMatchObject({ revised: false, brokenInputs: ["policy/context.md"] });
  expect(byId.combined).toMatchObject({ revised: true, newDisputes: 1 });
  expect(byId.reverted.revised).toBe(false);
  const result = compare(rows);
  expect(result.cases).toHaveLength(20);
  expect(result.cases.find((c) => c.id === "repeat")?.material).toBe(false);
  // A second signature on an old objection supplies no new reason to act.
  for (const arm of Object.values(result.primary)) expect(arm.noise).toContain("repeat");
  expect(result).not.toHaveProperty("countRepeatedObjection");
  if (process.env.DAFTARI_REPLAY_547) {
    console.info("DAFTARI_547_BASELINE", JSON.stringify({ version: DAFTARI_VERSION, rows }));
    console.info("DAFTARI_547_SCORES", JSON.stringify({ version: DAFTARI_VERSION, ...result }));
  }
}, 60_000);

const quiet: Signals = {
  revised: false,
  superseded: false,
  expired: false,
  newDisputes: 0,
  pinned: false,
};

it("holds time and dispute triggers constant and varies only revision sensitivity", () => {
  const rewrite = { ...quiet, revised: true };
  expect(reasons(rewrite, "explicit")).toEqual([]);
  expect(reasons(rewrite, "every")).toEqual(["revision"]);
  expect(reasons({ ...rewrite, pinned: true }, "explicit")).toEqual(["revision"]);
  for (const mode of ["explicit", "every"] as const) {
    expect(reasons(quiet, mode)).toEqual([]);
    expect(reasons({ ...quiet, expired: true }, mode)).toEqual(["expired"]);
    expect(reasons({ ...quiet, newDisputes: 1 }, mode)).toEqual(["dispute"]);
    expect(reasons({ ...quiet, superseded: true }, mode)).toEqual(["superseded"]);
  }
});

it("counts one review per episode even with several reasons or repeated polling", () => {
  const a = { ...quiet, newDisputes: 2, revised: true };
  const b = { ...quiet, expired: true };
  const polls = [a, a, b, b].map((s, i) => ({
    id: i < 2 ? "A" : "B",
    material: i < 2,
    reasons: reasons(s, "every"),
  }));
  expect(summarize(polls)).toMatchObject({
    cards: 2,
    tp: 1,
    fp: 1,
    fn: 0,
    tn: 0,
    precision: 0.5,
    recall: 1,
  });
  expect(summarize([])).toMatchObject({ precision: null, recall: null });
  expect(summarize([{ id: "C", material: true, reasons: [] }])).toMatchObject({
    fn: 1,
    precision: null,
    recall: 0,
  });
});

it("keeps the operator record separate from the published ruling and keeps operational controls out of scoring", async () => {
  const checks = await inspectEnrollment();
  expect(checks).toMatchObject({
    rawPreserved: true,
    ownerConfigured: true,
    rulingUnchanged: true,
    restrictedReaderSeesRecord: false,
    publicContainsTermsPath: false,
    ownerCanReadBefore: true,
    ownerCanReadAfterTransfer: false,
    operatorCanReadRemovedEvidence: false,
    reviewDueBefore: false,
    reviewDueOnDate: true,
    termsExpiredOnDate: false,
  });
});
