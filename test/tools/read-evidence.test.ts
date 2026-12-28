// The content served to a run, the content present at save, and the content
// an employee sees later can all be different. No sleeps or wall-clock races.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { consumesPath } from "../../src/curation/consumes.js";
import { readReadLog, recordRead } from "../../src/curation/read-log.js";
import type { Result } from "../../src/frontmatter/types.js";
import { vaultConsumes } from "../../src/tools/consumes.js";
import { vaultStaleness } from "../../src/tools/edge-staleness.js";
import { vaultRead } from "../../src/tools/read.js";
import { vaultSearch } from "../../src/tools/search.js";
import { vaultWrite } from "../../src/tools/write.js";
import { cleanupVault, makeTempVault } from "../helpers/temp-vault.js";

const source = "pricing/atlas.md";
const brief = "pricing/brief.md";
const other = "competitive-intel/background.md";
const run = "sales";
const reader = {
  user: "sam",
  roleName: "sales",
  role: { read: ["pricing"], write: [], ratify: false, promote: false },
};

function value<T>(result: Result<T>): T {
  if (!result.ok) throw result.error;
  return result.value;
}

describe("compiled evidence uses the actual read revision", () => {
  let root: string;
  async function write(path: string, body: string, run_id?: string) {
    value(
      await vaultWrite(root, {
        path,
        body: `${body}\n`,
        agent: "editor",
        run_id,
        frontmatter: {
          title: path === brief ? "Atlas brief" : path,
          collection: path.split("/")[0],
          domain: "accumulation",
          confidence: "high",
          status: "draft",
          provenance: "direct",
          created: "2026-01-01",
          sources: path === brief ? [source] : [],
        },
      }),
    );
  }
  const save = () => write(brief, "Promise 30 days.", run);
  const see = async (path = source) => value(await vaultRead(root, path, undefined, run));
  const standing = async () => value(await vaultRead(root, brief, reader)).upstream_staleness;
  const search = async () =>
    value(await vaultSearch(root, { query: "Atlas" }, reader)).hits.find((h) => h.path === brief);
  const inputs = async () => value(await vaultConsumes(root, { artifact: brief }, reader)).edges;
  beforeEach(async () => {
    root = makeTempVault();
    mkdirSync(join(root, ".daftari"), { recursive: true });
    writeFileSync(join(root, ".daftari/config.yaml"), "version: 1\nauto_commit: false\n");
    await write(source, "Returns within 30 days.");
  });
  afterEach(() => cleanupVault(root));

  it.each(["before", "after"])("shows drift when the source changes %s save", async (order) => {
    const seen = await see();
    if (order === "before") await write(source, "Returns within 14 days.");
    await save();
    if (order === "after") await write(source, "Returns within 14 days.");
    const state = await standing();
    expect(state?.edges[0].staleness).toBe("pending-broken");
    expect(state?.pending_broken).toBe(1);
    expect(state?.banner).toBeTruthy();
    expect((await search())?.pendingBrokenUpstream).toBe("some");
    const report = value(await vaultStaleness(root, { artifact: brief }, reader));
    expect(report).toMatchObject({ summary: { pending_broken: 1 } });
    const log = value(await readReadLog(root)).find((r) => r.run_id === run);
    expect(log?.version).toBe(seen.version);
    expect(state?.edges[0].baseline).toBe(log?.timestamp);
    expect(state?.edges[0].read_version).toBe(seen.version);
    expect(await inputs()).toMatchObject([
      { unit: source, read_version: seen.version, read_ts: log?.timestamp },
    ]);
    expect(value(await vaultRead(root, brief)).content).toContain("Promise 30 days");
  });

  it("pins one revision across repeated identical reads and ignores search snippets", async () => {
    const seen = await see();
    await see("pricing/./atlas.md");
    await write(other, "Atlas competitor.");
    value(await vaultSearch(root, { query: "Atlas", run_id: run }));
    await save();
    const all = value(await vaultConsumes(root, { artifact: brief })).edges;
    expect(all).toHaveLength(1);
    expect(all[0].read_version).toBe(seen.version);
    expect(await standing()).toMatchObject({ edges: [{ staleness: "current" }], banner: null });
  });

  it("detects a pre-save external edit even if no provenance write separates the versions", async () => {
    const file = join(root, source);
    const raw = readFileSync(file, "utf8");
    writeFileSync(file, raw.replace(/\r?\n/g, "\r\n"));
    const seen = await see();
    writeFileSync(file, raw);
    await save();
    expect((await standing())?.edges[0].staleness).toBe("current");
    expect((await inputs())[0].read_version).toBe(seen.version);
    writeFileSync(file, raw.replace("30 days", "14 days"));
    await save();
    expect((await standing())?.edges[0].staleness).toBe("pending-broken");
  });

  it.each(["reordered", "minimal"])(
    "recognizes bookkeeping on %s YAML without changing the original read token",
    async (layout) => {
      const file = join(root, source);
      const prior = readFileSync(file, "utf8").replace("updated_by: editor", "updated_by: ops");
      const authored =
        layout === "reordered"
          ? prior.replace(/(title: [^\n]+\n)(domain: [^\n]+\n)/, "$2$1")
          : `---
title: pricing/atlas.md
domain: accumulation
collection: pricing
status: draft
confidence: high
created: 2026-01-01
updated: 2026-01-01
updated_by: ops
provenance: direct
---

Returns within 30 days.
`;
      expect(authored).not.toBe(prior);
      writeFileSync(file, authored);
      const seen = await see();
      await write(source, "Returns within 30 days.");
      await save();
      expect((await inputs())[0].read_version).toBe(seen.version);
      expect(value(await vaultRead(root, source)).version).not.toBe(seen.version);
      expect((await standing())?.edges[0].staleness).toBe("pending-compatible");
    },
  );

  it("still catches an external change to custom metadata after bookkeeping", async () => {
    const file = join(root, source);
    const prior = readFileSync(file, "utf8").replace("updated_by: editor", "updated_by: ops");
    writeFileSync(file, prior.replace("title:", "contract: {window: 30, team: ops}\ntitle:"));
    await see();
    await write(source, "Returns within 30 days.");
    await save();
    expect((await standing())?.edges[0].staleness).toBe("pending-compatible");
    const saved = readFileSync(file, "utf8");
    expect(saved).toContain("window: 30");
    writeFileSync(file, saved.replace("window: 30", "window: 14"));
    expect((await standing())?.edges[0].staleness).toBe("pending-broken");
  });

  it("a bookkeeping write cannot mask a separate change to the observed source", async () => {
    await see();
    await write(source, "Returns within 30 days.");
    await save();
    expect((await standing())?.edges[0].staleness).toBe("pending-compatible");
    const file = join(root, source);
    writeFileSync(file, readFileSync(file, "utf8").replace("30 days", "14 days"));
    expect((await standing())?.edges[0].staleness).toBe("pending-broken");
  });

  it("reports uncertainty for several revisions until a fresh run chooses one", async () => {
    await see();
    await write(source, "Returns within 14 days.");
    await see();
    await save();
    const state = await standing();
    expect(state?.edges[0].staleness).toBe("pending-unchecked");
    expect(state?.edges[0].reason).toMatch(/multiple/i);
    expect(state?.pending_broken).toBe(0);
    expect(state?.banner).toBeTruthy();
    expect((await search())?.pendingUncheckedUpstream).toBe("some");
    expect((await inputs())[0].read_version).toBeUndefined();
    value(await vaultRead(root, source, undefined, "revised"));
    await write(brief, "Promise 14 days.", "revised");
    expect((await standing())?.edges[0].staleness).toBe("current");
    const history = value(
      await vaultConsumes(root, { artifact: brief, include_history: true }),
    ).edges;
    expect(history).toHaveLength(2);
    expect(history[0].read_issue).toBe("multiple");
  });

  it("does not promote an unversioned journal entry to the bytes on disk", async () => {
    value(await recordRead(root, { file: source, tool: "vault_read", run_id: run }));
    await save();
    expect((await standing())?.edges[0].staleness).toBe("pending-unchecked");
    expect((await inputs())[0].read_version).toBeUndefined();
    await see();
    await save();
    expect((await standing())?.edges[0].staleness).toBe("pending-unchecked");
  });

  it("preserves later proof of change for a legacy compile without certifying the original read", async () => {
    await see();
    await save();
    const original = (await inputs())[0];
    const legacy = {
      artifact: brief,
      unit: source,
      run_id: run,
      edge_type: "whole-doc-read",
      fields: ["*"],
      compile_ts: original.compile_ts,
      unit_hash: original.unit_hash,
    };
    writeFileSync(consumesPath(root), `${JSON.stringify(legacy)}\n`);
    expect((await standing())?.edges[0].staleness).toBe("pending-unchecked");
    await write(source, "Returns within 14 days.");
    expect((await standing())?.edges[0].staleness).toBe("pending-broken");
  });

  it("keeps incidental reads separate and coarsens a changed private input for a restricted reader", async () => {
    await write(other, "Sensitive terms.");
    await see();
    const hidden = await see(other);
    await write(other, "Revised terms.");
    await save();
    const all = value(await vaultConsumes(root, { artifact: brief })).edges;
    expect(all.map((e) => e.unit)).toEqual([source, other]);
    const visible = await inputs();
    expect(visible.map((e) => e.unit)).toEqual([source]);
    const state = await standing();
    expect(state).toMatchObject({
      hidden_pending: "some",
      pending_broken: 0,
      edges: [{ unit: source, staleness: "current" }],
    });
    expect((await search())?.hiddenPendingUpstream).toBe("some");
    const json = JSON.stringify({ state, visible });
    expect(json).not.toContain(other);
    expect(json).not.toContain(hidden.version);
    expect((await vaultRead(root, other, reader, "denied")).ok).toBe(false);
    await write(brief, "A new claim", "denied");
    expect(value(await readReadLog(root)).filter((e) => e.run_id === "denied")).toHaveLength(0);
  });
});
