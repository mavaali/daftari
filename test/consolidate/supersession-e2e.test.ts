// `consolidate --mode supersession` end to end: only the LLM is mocked. The two
// notes share no derives_from edge, which is the normal case for a stale note.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ok } from "../../src/frontmatter/types.js";

let calls = 0;
vi.mock("../../src/eval/llm.js", async () => ({
  ...(await vi.importActual<typeof import("../../src/eval/llm.js")>("../../src/eval/llm.js")),
  createAnthropicClient: () => ({
    completeJson: async (opts: { user: string }) => {
      calls++;
      const parsed = { replaces: opts.user.includes("6:30"), reason: "7:00 became 6:30" };
      return ok({ text: "", parsed, input_tokens: 10, output_tokens: 5, stop_reason: "end_turn" });
    },
  }),
}));

const { runConsolidate } = await import("../../src/consolidate/index.js");
const { listStagedActions, recordDecision } = await import("../../src/curation/staged-actions.js");
const { commit } = await import("../../src/utils/git.js");

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const note = (title: string, created: string) =>
  `---\ntitle: ${title}\ndomain: accumulation\ncollection: c\nstatus: canonical\nconfidence: high\ncreated: ${created}\nupdated: ${daysAgo(1)}\nupdated_by: agent:test\nprovenance: direct\nsources: []\nsuperseded_by: null\nttl_days: 90\ntags: []\n---\n# ${title}\n`;

let dir: string;
let out: string;
beforeEach(async () => {
  vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
  vi.stubEnv("DAFTARI_LLM_TRANSPORT", "");
  dir = mkdtempSync(join(tmpdir(), "daftari-sp3-e2e-"));
  mkdirSync(join(dir, ".daftari"));
  writeFileSync(join(dir, "old.md"), note("Briefing at 7:00", daysAgo(20)));
  writeFileSync(join(dir, "new.md"), note("Briefing at 6:30", daysAgo(2)));
  await commit(dir, ["old.md", "new.md"], "seed", "agent:test");
  out = "";
  calls = 0;
  vi.spyOn(process.stdout, "write").mockImplementation((s) => {
    out += String(s);
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const run = async (shadow: boolean) => {
  writeFileSync(join(dir, ".daftari", "config.yaml"), `version: 1\nshadow_mode: ${shadow}\n`);
  await runConsolidate(["--vault", dir, "--mode", "supersession"]);
  const staged = await listStagedActions(dir);
  if (!staged.ok) throw staged.error;
  return staged.value;
};

it("live: finds the unlinked pair, stages it once, and does not re-check unchanged docs", async () => {
  const staged = await run(false);
  expect(staged).toHaveLength(1);
  expect(staged[0]).toMatchObject({
    actionType: "supersede",
    targetPath: "old.md",
    proposedDiff: { superseded_by: "new.md" },
    status: "pending",
  });
  expect(out).toContain("docs 2/2 checked, 0 left | pairs: staged 1");
  expect(readFileSync(join(dir, "old.md"), "utf-8")).toContain("status: canonical");

  out = "";
  expect(await run(false)).toHaveLength(1);
  expect(out).toContain("docs 0/0 checked, 0 left | pairs: none");
  expect(calls).toBe(1);
});

it("shadow: reports the pair, stages nothing, and leaves it for the live run", async () => {
  expect(await run(true)).toEqual([]);
  expect(out).toContain("would-stage 1");
  expect(out).toContain("old.md → new.md");
  expect(await run(false)).toHaveLength(1);
});

it("finds a replacement written to disk after the index was built", async () => {
  await run(false);
  writeFileSync(join(dir, "newest.md"), note("Briefing at 6:30 sharp", daysAgo(1)));
  const staged = await run(false);
  expect(staged.map((a) => (a.proposedDiff as { superseded_by: string }).superseded_by)).toContain(
    "newest.md",
  );
});

it("after a rejection, correcting only the dates brings the pair back the other way", async () => {
  const [first] = await run(false);
  await recordDecision(dir, first.id, {
    status: "rejected",
    ratifiedAt: new Date().toISOString(),
    ratifiedBy: "human:test",
  });
  writeFileSync(join(dir, "old.md"), note("Briefing at 7:00", daysAgo(1)));
  const staged = await run(false);
  expect(staged.map((a) => a.targetPath)).toEqual(["old.md", "new.md"]);
  expect(await run(false)).toHaveLength(2);
});

it("a note that starts in the future is checked once its date arrives", async () => {
  const dated = (title: string, created: string, validFrom: string) =>
    note(title, created).replace("ttl_days: 90", `valid_from: ${validFrom}\nttl_days: 90`);
  writeFileSync(join(dir, "old.md"), dated("Briefing at 7:00", daysAgo(20), daysAgo(20)));
  writeFileSync(join(dir, "new.md"), dated("Briefing at 6:30", daysAgo(2), daysAgo(-3)));
  expect(await run(false)).toEqual([]);
  vi.useFakeTimers({ now: Date.now() + 4 * 86_400_000, toFake: ["Date"] });
  try {
    expect((await run(false)).map((a) => a.targetPath)).toEqual(["old.md"]);
  } finally {
    vi.useRealTimers();
  }
});
