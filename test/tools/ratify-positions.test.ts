import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireLock, openLockDb, releaseLock } from "../../src/access/locks.js";
import { recordPositionTensions } from "../../src/curation/position-tensions.js";
import { getStagedActionById, nowISO, recordDecision } from "../../src/curation/staged-actions.js";
import { listTensions, resolveTension, TENSIONS_LOCK_KEY } from "../../src/curation/tension.js";
import type { Result } from "../../src/frontmatter/types.js";
import { vaultAssert, vaultConsolidate } from "../../src/tools/positions.js";
import { vaultRead } from "../../src/tools/read.js";
import { vaultSearch } from "../../src/tools/search.js";
import { vaultRatify, vaultStageAction } from "../../src/tools/staged-actions.js";
import { vaultWrite } from "../../src/tools/write.js";
import { ensureGitRepo, statusPorcelain } from "../../src/utils/git.js";
import { cleanupVault, makeTempVault } from "../helpers/temp-vault.js";

const path = "pricing/atlas.md";
const role = { read: ["pricing"], write: ["pricing"], promote: false, ratify: false };
const author = { user: "li", roleName: "writer", role };
const proposer = { user: "dev", roleName: "field", role: { ...role, proposeOnly: true } };
const reviewer = { user: "jo", roleName: "reviewer", role: { ...role, ratify: true } };
const reader = { user: "sam", roleName: "reader", role: { ...role, write: [] } };
const support = { path, agent: "editor", stance: "assert", confidence: "high" };
const objection = { ...support, stance: "dispute", statement: "The pilot ended." };

function value<T>(result: Result<T>): T {
  if (!result.ok) throw result.error;
  return result.value;
}

describe("approval of a proposed position", () => {
  let root: string;
  function configure(shadow = false, autoCommit = false) {
    writeFileSync(
      join(root, ".daftari/config.yaml"),
      `version: 1\nauto_commit: ${autoCommit}\nshadow_mode: ${shadow}\n`,
    );
  }

  beforeEach(async () => {
    root = makeTempVault();
    mkdirSync(join(root, ".daftari"), { recursive: true });
    configure();
    value(
      await vaultWrite(root, {
        path,
        agent: "setup",
        body: "Atlas returns within 30 days.\n",
        frontmatter: {
          title: "Atlas returns",
          collection: "pricing",
          domain: "accumulation",
          status: "canonical",
          provenance: "direct",
          confidence: "high",
          created: "2026-01-01",
          positions: [],
        },
      }),
    );
    value(await vaultAssert(root, support, author));
  });
  afterEach(() => cleanupVault(root));

  async function propose(stance = "dispute") {
    const staged = value(await vaultAssert(root, { ...objection, stance }, proposer));
    if (!staged.staged_id) throw new Error("Expected a staged assertion");
    return staged.staged_id;
  }

  function decide(id: string, decision = "approve") {
    return vaultRatify(root, { id, decision, principal: "review-client" }, reviewer);
  }

  async function conflicts() {
    return value(await listTensions(root)).filter((t) => t.kind === "positional" && !t.resolved);
  }

  it("attributes one new opposition to the proposer and surfaces it on read and search", async () => {
    const id = await propose();
    expect(await conflicts()).toHaveLength(0);
    const approved = value(await decide(id));
    const open = await conflicts();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      loggedBy: "dev",
      positionA: "pos-001",
      positionB: "pos-002",
      sourceA: path,
      sourceB: path,
      claimB: "The pilot ended.",
    });
    expect(approved).toMatchObject({ applied: true, tension_ids: [open[0].id] });
    expect(value(await getStagedActionById(root, id))).toMatchObject({
      status: "ratified",
      decidedByPrincipal: "jo",
    });
    const doc = value(await vaultRead(root, path, reader));
    expect(doc.contestedCount).toBe(1);
    expect(doc.frontmatter.confidence).toBe("low");
    expect(doc.frontmatter.org_position).toBeNull();
    const hits = value(await vaultSearch(root, { query: "Atlas" }, reader)).hits;
    expect(hits.find((hit) => hit.path === path)?.contestedCount).toBe(1);
    expect((await decide(id)).ok).toBe(false);
    expect(await conflicts()).toHaveLength(1);
  });

  async function blockCommit() {
    value(await ensureGitRepo(root));
    configure(false, true);
    const lock = join(root, ".git/index.lock");
    writeFileSync(lock, "", { flag: "wx" });
    return () => unlinkSync(lock);
  }

  it("keeps a direct objection visible when its Git commit fails after the write", async () => {
    const unblock = await blockCommit();
    const result = await vaultAssert(root, objection, { ...author, user: "dev" });
    unblock();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toMatch(/written and indexed.*commit failed/);
    const doc = value(await vaultRead(root, path, reader));
    expect(doc.frontmatter.positions).toHaveLength(2);
    expect(doc.contestedCount).toBe(1);
    expect(await conflicts()).toMatchObject([{ loggedBy: "dev", positionB: "pos-002" }]);
  });

  it("recovers a landed approval after Git fails without repeating the write or the tension", async () => {
    const id = await propose();
    const unblock = await blockCommit();
    const result = await decide(id);
    expect(result.ok).toBe(false);
    expect(value(await vaultRead(root, path)).frontmatter.positions).toHaveLength(2);
    expect(value(await getStagedActionById(root, id))?.status).toBe("applying");
    if (!result.ok) expect(result.error.message).toMatch(/commit failed[\s\S]*resolve_interrupted/);
    expect((await decide(id)).ok).toBe(false);
    expect(await conflicts()).toMatchObject([{ loggedBy: "dev", positionB: "pos-002" }]);
    const resolve = () =>
      vaultRatify(root, { id, principal: "jo", resolve_interrupted: "landed" }, reviewer);
    expect((await resolve()).ok).toBe(false);
    unblock();
    const recovered = value(await resolve());
    expect(recovered).toMatchObject({
      applied: false,
      resolved_interrupted: "landed",
      commit: expect.any(String),
      tension_ids: [],
    });
    expect(value(await statusPorcelain(root, [path]))).toHaveLength(0);
    expect(value(await getStagedActionById(root, id))?.status).toBe("ratified");
    expect(value(await vaultRead(root, path)).frontmatter.positions).toHaveLength(2);
    expect(await conflicts()).toHaveLength(1);
  });

  it("opens only the new pair after a ruling and preserves the original dissent", async () => {
    value(await vaultAssert(root, objection, { ...author, user: "asha" }));
    value(await vaultConsolidate(root, { ...support, resolve_tensions: "dissent" }, reviewer));
    expect(await conflicts()).toHaveLength(0);
    value(await decide(await propose()));
    const open = await conflicts();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ positionA: "pos-001", positionB: "pos-003" });
    const doc = value(await vaultRead(root, path, reader));
    expect(doc.ratified_view?.open_tension_ids).toEqual([open[0].id]);
    expect(doc.ratified_view?.dissent.map((p) => p.principal)).toEqual(["asha"]);
    expect(doc.frontmatter.confidence).toBe("high");
  });

  it("keeps rejection, qualification, stale approval and shadow dispatch out of the log", async () => {
    value(await decide(await propose(), "reject"));
    value(await decide(await propose("qualify")));
    const id = await propose();
    configure(true);
    expect(value(await decide(id))).toMatchObject({ shadow: true, applied: false });
    configure();
    value(await vaultAssert(root, support, author));
    expect((await decide(id)).ok).toBe(false);
    expect(value(await getStagedActionById(root, id))?.status).toBe("pending");
    expect(await conflicts()).toHaveLength(0);
  });

  it("refuses interrupted approval recovery when the body matches but the position never landed", async () => {
    const id = await propose();
    value(
      await recordDecision(root, id, {
        status: "applying",
        ratifiedAt: nowISO(),
        ratifiedBy: "jo",
      }),
    );
    const result = await vaultRatify(
      root,
      { id, principal: "jo", resolve_interrupted: "landed" },
      reviewer,
    );
    expect(result.ok).toBe(false);
    expect(value(await getStagedActionById(root, id))?.status).toBe("applying");
    expect(await conflicts()).toHaveLength(0);
  });

  async function interruptedAfterWrite() {
    const id = await propose();
    const proposal = value(
      await recordDecision(root, id, {
        status: "applying",
        ratifiedAt: nowISO(),
        ratifiedBy: "jo",
      }),
    );
    value(
      await vaultWrite(
        root,
        {
          path,
          agent: "jo",
          ...(proposal.proposedDiff as Record<string, unknown>),
          base_version: proposal.baseVersion,
        },
        reviewer,
      ),
    );
    expect(await conflicts()).toHaveLength(0);
    return id;
  }

  it("does not mint or reopen an adjudicated pair on interrupted recovery", async () => {
    const id = await interruptedAfterWrite();
    const { title, positions } = value(await vaultRead(root, path)).frontmatter;
    if (!positions?.[1]) throw new Error("expected a landed dispute");
    const minted = await recordPositionTensions(root, path, {
      title,
      positions,
      newPosition: positions[1],
    });
    expect(minted.tension_ids).toHaveLength(1);
    value(
      await resolveTension(root, minted.tension_ids[0], {
        resolved_at: nowISO(),
        resolved_by: "jo",
        kind: "accepted",
      }),
    );
    const result = value(
      await vaultRatify(root, { id, principal: "jo", resolve_interrupted: "landed" }, reviewer),
    );
    expect(result.tension_ids).toEqual([]);
    expect(value(await listTensions(root))).toHaveLength(1);
    expect(await conflicts()).toEqual([]);
  });

  it("does not allow a ratifier without write authority to recover a landed assertion", async () => {
    const id = await interruptedAfterWrite();
    const noWrite = { ...reviewer, role: { ...reviewer.role, write: [] } };
    const result = await vaultRatify(
      root,
      { id, principal: "jo", resolve_interrupted: "landed" },
      noWrite,
    );
    expect(result.ok).toBe(false);
    expect(value(await getStagedActionById(root, id))?.status).toBe("applying");
    expect(await conflicts()).toEqual([]);
  });

  it("completes the missing tension for a landed assertion without reapplying it", async () => {
    const id = await interruptedAfterWrite();
    const result = value(
      await vaultRatify(root, { id, principal: "jo", resolve_interrupted: "landed" }, reviewer),
    );
    const open = await conflicts();
    expect(open).toHaveLength(1);
    expect(result).toMatchObject({
      applied: false,
      resolved_interrupted: "landed",
      tension_ids: [open[0].id],
    });
    expect(value(await vaultRead(root, path)).frontmatter.positions).toHaveLength(2);
  });

  it("does not publish a simulated direct objection", async () => {
    configure(true);
    const simulation = value(await vaultAssert(root, objection, reviewer));
    expect(await conflicts()).toHaveLength(0);
    expect(simulation).toMatchObject({ shadow: true, tension_ids: [] });
    expect(value(await vaultRead(root, path)).frontmatter.positions).toHaveLength(1);
  });

  it("records each opposite live pair when an author replaces their own position", async () => {
    value(await vaultAssert(root, support, { ...author, user: "asha" }));
    value(await decide(await propose("assert")));
    value(await decide(await propose()));
    const open = await conflicts();
    expect(open.map((t) => [t.positionA, t.positionB])).toEqual([
      ["pos-001", "pos-004"],
      ["pos-002", "pos-004"],
    ]);
  });

  it("reports a failed tension append without making the applied write retryable", async () => {
    const id = await propose();
    const db = value(openLockDb(root));
    try {
      value(acquireLock(db, TENSIONS_LOCK_KEY, "other"));
      const approved = value(await decide(id));
      expect(approved).toMatchObject({
        applied: true,
        tension_ids: [],
        tension_error: expect.any(String),
      });
    } finally {
      releaseLock(db, TENSIONS_LOCK_KEY, "other");
      db.close();
    }
    expect(value(await getStagedActionById(root, id))?.status).toBe("ratified");
    expect(value(await vaultRead(root, path)).frontmatter.positions).toHaveLength(2);
    expect((await decide(id)).ok).toBe(false);
    expect(await conflicts()).toHaveLength(0);
  });

  it("never treats an arbitrary staged diff or its rationale as an authenticated assertion", async () => {
    const original = value(await vaultRead(root, path));
    const first = original.frontmatter.positions?.[0];
    const diff = {
      frontmatter: {
        positions: [first, { ...first, id: "pos-002", principal: "dev", stance: "dispute" }],
        contested: true,
      },
      body: original.content,
      asserted_position_id: "pos-002",
    };
    const { id } = value(
      await vaultStageAction(
        root,
        {
          action_type: "write",
          proposed_by: "editor",
          target_path: path,
          rationale: "propose-only role 'field': position dispute by 'dev' staged for ratification",
          proposed_diff: diff,
          asserted_position_id: "pos-002",
        },
        proposer,
      ),
    );
    expect(value(await decide(id)).applied).toBe(true);
    expect(await conflicts()).toHaveLength(0);
  });
});
