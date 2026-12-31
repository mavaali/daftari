// Integration: supersession checks over the REAL staged-actions store, with a
// mocked judge. Propose-only: nothing here may apply a supersession.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkPair,
  runSupersessionPass,
  type SupersessionDeps,
  type SupersessionDoc,
} from "../../src/consolidate/supersession.js";
import {
  listStagedActions,
  recordDecision,
  type StagedAction,
} from "../../src/curation/staged-actions.js";
import { err, ok } from "../../src/frontmatter/types.js";

const OLD = "notes/day-0001.md"; // briefing at 7:00
const NEW = "notes/day-0019.md"; // briefing moved to 6:30

let root: string;
let older: SupersessionDoc;
let newer: SupersessionDoc;
let verdict: unknown;
let judge: ReturnType<typeof vi.fn>;
let deps: SupersessionDeps;

const doc = (path: string, o: Partial<SupersessionDoc>): SupersessionDoc => ({
  path,
  content: "body",
  validFrom: null,
  saidAt: null,
  created: "2026-01-01",
  retired: false,
  ...o,
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "daftari-supersession-"));
  mkdirSync(join(root, ".daftari"), { recursive: true });
  older = doc(OLD, { content: "Briefing is at 7:00." });
  newer = doc(NEW, { content: "Briefing moved to 6:30.", created: "2026-01-19" });
  verdict = { replaces: true, reason: "7:00 became 6:30" };
  judge = vi.fn(async () =>
    ok({ text: "", parsed: verdict, input_tokens: 50, output_tokens: 10, stop_reason: "end_turn" }),
  );
  deps = {
    vaultRoot: root,
    agent: "agent:consolidate",
    model: "test-model",
    llm: { completeJson: judge } as unknown as SupersessionDeps["llm"],
    shadowMode: false,
    today: () => "2026-12-30",
  };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function staged(): Promise<StagedAction[]> {
  const res = await listStagedActions(root);
  if (!res.ok) throw res.error;
  return res.value;
}

describe("checkPair", () => {
  it.each([
    ["older first", () => checkPair(older, newer, deps)],
    ["newer first", () => checkPair(newer, older, deps)],
  ])("stages one pending proposal retiring the older doc (%s)", async (_, run) => {
    expect(await run()).toMatchObject({ outcome: "staged", llmCalls: 1, inputTokens: 50 });
    const all = await staged();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      actionType: "supersede",
      targetPath: OLD,
      proposedDiff: { superseded_by: NEW },
      status: "pending",
    });
  });

  it("stages nothing when the newer doc does not replace the older", async () => {
    verdict = { replaces: false, reason: "different subjects" };
    expect((await checkPair(older, newer, deps)).outcome).toBe("not-a-replacement");
    expect(await staged()).toEqual([]);
  });

  it("reports but does not stage in shadow mode", async () => {
    const r = await checkPair(older, newer, { ...deps, shadowMode: true });
    expect(r.outcome).toBe("would-stage");
    expect(r.detail).toContain(`${OLD} → ${NEW}`);
    expect(await staged()).toEqual([]);
  });

  it.each([
    ["tie", () => (newer.created = older.created)],
    ["incomparable", () => (older.validFrom = "2024-01-01")],
    [
      "not-yet-valid",
      () => {
        older.validFrom = "2026-01-01";
        newer.validFrom = "2027-06-01";
      },
    ],
    ["already-handled", () => (older.retired = true)],
    ["too-long", () => (older.content = "x".repeat(6001))],
  ] as const)("reports %s without asking the judge or staging", async (outcome, arrange) => {
    arrange();
    expect(await checkPair(older, newer, deps)).toEqual({
      outcome,
      llmCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
    });
    expect(judge).not.toHaveBeenCalled();
    expect(await staged()).toEqual([]);
  });

  it("does not propose the same pair twice while the first is pending", async () => {
    await checkPair(older, newer, deps);
    expect((await checkPair(older, newer, deps)).outcome).toBe("already-handled");
    expect(await staged()).toHaveLength(1);
    expect(judge).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["rejected", 1],
    ["expired", 2],
  ] as const)("after a %s proposal, a repeat check leaves %i in the store", async (status, n) => {
    await checkPair(older, newer, deps);
    const [a] = await staged();
    const res = await recordDecision(root, a.id, {
      status,
      ratifiedAt: "2026-12-30T00:00:00Z",
      ratifiedBy: "human:test",
    });
    expect(res.ok).toBe(true);
    await checkPair(older, newer, deps);
    expect(await staged()).toHaveLength(n);
  });

  it("after a rejection, correcting the dates allows the opposite proposal, once", async () => {
    await checkPair(older, newer, deps);
    const [a] = await staged();
    await recordDecision(root, a.id, {
      status: "rejected",
      ratifiedAt: "2026-12-30T00:00:00Z",
      ratifiedBy: "human:test",
    });
    [older.created, newer.created] = [newer.created, older.created];
    expect((await checkPair(older, newer, deps)).outcome).toBe("staged");
    expect((await checkPair(older, newer, deps)).outcome).toBe("already-handled");
    expect((await staged()).map((s) => s.targetPath)).toEqual([older.path, newer.path]);
  });

  it("hides a distilled note's generated provenance block from the judge, and nothing else", async () => {
    older.content +=
      "\n\n## Provenance\n\n- **Pipeline:** distill (compile-on-ingest)\n- **Run id:** `r1`\n";
    newer.content += "\n\n## Provenance\n\nAna said so.";
    await checkPair(older, newer, deps);
    const { user } = judge.mock.calls[0][0] as { user: string };
    expect(user).toContain("Briefing is at 7:00.");
    expect(user).not.toContain("Run id");
    expect(user).toContain("Ana said so.");
  });

  it("surfaces a malformed verdict as a failure, staging nothing", async () => {
    verdict = { replaces: "yes" };
    expect((await checkPair(older, newer, deps)).outcome).toBe("failed");
    expect(await staged()).toEqual([]);
  });
});

describe("runSupersessionPass", () => {
  const pass = (checked: string[], neighbors: Record<string, string[]>) =>
    runSupersessionPass(
      [NEW, OLD],
      new Map([
        [OLD, older],
        [NEW, newer],
      ]),
      async (p) => (neighbors[p] ? ok(neighbors[p]) : err(new Error("no index"))),
      deps,
      (p) => checked.push(p),
    );

  it("judges a pair once when both docs are queued and list each other", async () => {
    const checked: string[] = [];
    const r = await pass(checked, { [NEW]: [OLD, "gone.md"], [OLD]: [NEW] });
    expect(judge).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ docsChecked: 2, counts: { staged: 1 }, llmCalls: 1, errors: [] });
    expect(checked).toEqual([NEW, OLD]);
  });

  it("leaves both docs unchecked when their pair fails, so the next run retries", async () => {
    verdict = null;
    const checked: string[] = [];
    const r = await pass(checked, { [NEW]: [OLD], [OLD]: [NEW] });
    expect(r).toMatchObject({ docsChecked: 0, counts: { failed: 1 } });
    expect(r.errors).toHaveLength(1);
    expect(checked).toEqual([]);
  });

  it("reports a failed neighbor search and moves on", async () => {
    const checked: string[] = [];
    const r = await pass(checked, { [OLD]: [NEW] });
    expect(r.errors[0]).toContain("neighbor search failed");
    expect(checked).toEqual([OLD]);
  });
});
