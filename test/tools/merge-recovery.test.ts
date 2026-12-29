import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireLock, openLockDb, releaseLock } from "../../src/access/locks.js";
import {
  getStagedActionById,
  stageAction,
  stagedActionsPath,
} from "../../src/curation/staged-actions.js";
import { ok, type Result } from "../../src/frontmatter/types.js";
import { reindexVault } from "../../src/search/reindex.js";
import { resetProviderForTests, setProviderForTests } from "../../src/search/vector.js";
import { getDocument, openIndexDb } from "../../src/storage/index-db.js";
import { vaultRatify } from "../../src/tools/staged-actions.js";
import { commit, log, statusPorcelain } from "../../src/utils/git.js";
import { cleanupVault } from "../helpers/temp-vault.js";

// Fail exactly one real write, before or after truncating its destination.
// This works on machines where chmod would still let the test user write.
const fault = vi.hoisted(() => ({ path: "", truncate: false, intended: "" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
      if (args[0] !== fault.path) return fs.writeFile(...args);
      fault.path = "";
      fault.intended = String(args[1]);
      if (fault.truncate) await fs.writeFile(args[0], fault.intended.slice(0, 18));
      throw new Error("injected write failure");
    },
  };
});

const a = "pricing/a.md",
  b = "pricing/b.md",
  target = "pricing/merged.md";
const human = "human:approver";
const args = { principal: human, decision: "approve" };
let vault: string;
let id: string;
const abs = (path: string) => join(vault, path);
const bytes = (path: string) => readFileSync(abs(path), "utf8");
const draft = (name: string) =>
  `---\ntitle: ${name}\ndomain: accumulation\ncollection: pricing\nstatus: draft\nconfidence: medium\ncreated: 2026-03-10\nupdated: 2026-05-05\nupdated_by: human:test\nprovenance: direct\n---\n\nOriginal ${name}\n`;
function value<T>(r: Result<T>) {
  if (!r.ok) throw r.error;
  return r.value;
}
const approve = () => vaultRatify(vault, { id, ...args });
const resolve = (resolution: "landed" | "not-landed") =>
  vaultRatify(vault, { id, resolve_interrupted: resolution, principal: "human:resolver" });
const status = async () => value(await getStagedActionById(vault, id))?.status;
async function seed(destination = target, existing = false) {
  const paths = existing ? [a, b, target] : [a, b];
  for (const path of paths) writeFileSync(abs(path), draft(path));
  value(await commit(vault, paths, "seed", "human:test"));
  value(await reindexVault(vault));
  id = value(
    await stageAction(vault, {
      actionType: "merge",
      targetPath: destination,
      proposedBy: "agent:curation-loop",
      rationale: "Consolidate",
      proposedDiff: { merge_from: [a, b], body: "# Combined\n\nMerged.\n" },
    }),
  ).id;
}
beforeEach(() => {
  vault = mkdtempSync(join(tmpdir(), "daftari-merge-recovery-"));
  mkdirSync(abs(".daftari"));
  mkdirSync(abs("pricing"));
  setProviderForTests({
    id: "merge-recovery",
    dim: 4,
    warm: async () => ok(undefined),
    embed: async (texts) => ok(texts.map(() => new Float32Array([1, 0, 0, 0]))),
  });
  fault.path = "";
  fault.truncate = false;
  fault.intended = "";
});
afterEach(() => {
  resetProviderForTests();
  cleanupVault(vault);
});

describe("interrupted staged merge", () => {
  it("reopens after the first write fails with every input untouched", async () => {
    await seed();
    fault.path = abs(target);
    const failed = await approve();
    expect(failed).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("injected write failure") },
    });
    expect(await status()).toBe("pending");
    expect(existsSync(abs(target))).toBe(false);
    expect(value(await statusPorcelain(vault, [target, a, b]))).toEqual([]);
    expect((await approve()).ok).toBe(true);
  });
  it.each([
    [target, target, true, false],
    [target, target, true, true],
    [target, a, false, false],
    [target, b, false, false],
    [target, b, true, true],
    [a, a, true, false],
    [a, b, false, false],
    [b, a, false, false],
  ] as const)(
    "keeps %s interrupted when writing %s fails (truncated %s, prior target %s)",
    async (destination, failedPath, truncate, existing) => {
      await seed(destination, existing);
      const before = value(await log(vault));
      fault.path = abs(failedPath);
      fault.truncate = truncate;
      const failed = await approve();
      expect(failed).toMatchObject({
        ok: false,
        error: { message: expect.stringMatching(/applying.*resolve_interrupted/s) },
      });
      expect(await status()).toBe("applying");
      expect((await approve()).ok).toBe(false);
      expect((await vaultRatify(vault, { id, decision: "reject", principal: human })).ok).toBe(
        false,
      );
      expect((await resolve("landed")).ok).toBe(false);
      expect((await resolve("not-landed")).ok).toBe(false);
      expect(value(await log(vault))).toEqual(before);
      expect(await status()).toBe("applying");
      // Model a server restart that reindexed the partially written tree.
      value(await reindexVault(vault));
      for (const path of [a, b]) writeFileSync(abs(path), draft(path));
      if (existing) writeFileSync(abs(target), draft(target));
      else if (existsSync(abs(target))) unlinkSync(abs(target));
      const settled = value(await resolve("not-landed"));
      expect(settled).toMatchObject({ applied: false, resolved_interrupted: "not-landed" });
      expect(await status()).toBe("pending");
      expect(value(await log(vault))).toEqual(before);
      const db = value(openIndexDb(vault, 4));
      try {
        expect(getDocument(db, a)?.status).toBe("draft");
        expect(getDocument(db, b)?.status).toBe("draft");
        expect(getDocument(db, target)?.content.trim()).toBe(
          existing ? `Original ${target}` : undefined,
        );
      } finally {
        db.close();
      }
      expect(value(await approve())).toMatchObject({ applied: true, commit: expect.any(String) });
      expect(value(await log(vault))).toHaveLength(before.length + 1);
    },
  );

  it("refuses a mistaken not-landed after all writes and a Git failure, even with a fresh cache", async () => {
    await seed();
    const lock = abs(".git/index.lock");
    writeFileSync(lock, "", { flag: "wx" });
    expect((await approve()).ok).toBe(false);
    unlinkSync(lock);
    value(await reindexVault(vault));
    expect((await resolve("not-landed")).ok).toBe(false);
    expect(await status()).toBe("applying");
    expect((await approve()).ok).toBe(false);
    expect(value(await resolve("landed"))).toMatchObject({
      applied: false,
      commit: expect.any(String),
    });
  });

  it("accepts exact manual completion, rejecting unrelated edits on the same path and leaving staged neighbors alone", async () => {
    await seed();
    fault.path = abs(b);
    const before = value(await log(vault));
    expect((await approve()).ok).toBe(false);
    const repaired = fault.intended;
    expect(repaired).toContain("superseded");
    writeFileSync(abs(b), `${repaired}\nAn unrelated edit.\n`);
    expect((await resolve("landed")).ok).toBe(false);
    expect((await resolve("not-landed")).ok).toBe(false);
    expect(bytes(b)).toContain("An unrelated edit.");
    expect(value(await log(vault))).toEqual(before);
    writeFileSync(abs(b), repaired);
    writeFileSync(abs("neighbor.md"), "keep staged");
    execFileSync("git", ["add", "--", "neighbor.md"], { cwd: vault });
    const recovered = value(await resolve("landed"));
    expect(recovered.applied).toBe(false);
    expect(value(await log(vault))[0]?.author).toBe(human);
    expect(value(await statusPorcelain(vault, ["neighbor.md"]))).toHaveLength(1);
    expect(value(await statusPorcelain(vault, [a, b, target]))).toEqual([]);
    const db = value(openIndexDb(vault, 4));
    try {
      expect(getDocument(db, target)?.content).toContain("Merged.");
      expect(getDocument(db, b)?.supersededBy).toBe(target);
    } finally {
      db.close();
    }
    expect(await status()).toBe("ratified");
    expect((await resolve("landed")).ok).toBe(false);
  });

  it("checks declared collection and every lease before reopening a restored merge", async () => {
    await seed();
    fault.path = abs(b);
    expect((await approve()).ok).toBe(false);
    writeFileSync(abs(a), draft(a));
    unlinkSync(abs(target));
    const limited = {
      user: "reviewer",
      roleName: "reviewer",
      role: { read: ["pricing"], write: ["pricing"], promote: false, ratify: true },
    };
    const request = { id, resolve_interrupted: "not-landed", principal: human };
    writeFileSync(abs(b), draft(b).replace("collection: pricing", "collection: finance"));
    expect(await vaultRatify(vault, request, limited)).toMatchObject({
      ok: false,
      error: { message: "access denied: cannot recover this merge" },
    });
    writeFileSync(abs(b), draft(b));
    const db = value(openLockDb(vault));
    try {
      value(acquireLock(db, b, "other-writer"));
      expect((await vaultRatify(vault, request, limited)).ok).toBe(false);
      expect(await status()).toBe("applying");
    } finally {
      releaseLock(db, b, "other-writer");
      db.close();
    }
    expect((await vaultRatify(vault, request, limited)).ok).toBe(true);
    const records = readFileSync(stagedActionsPath(vault), "utf8");
    expect(records).not.toContain("Original pricing");
    expect(records).toContain("merge_versions");
    const action = value(await getStagedActionById(vault, id));
    expect(action).not.toHaveProperty("mergeVersions");
    expect(action).not.toHaveProperty("merge_versions");
  });

  it("verifies the actual uncommitted originals, even with auto_commit off", async () => {
    writeFileSync(abs(".daftari/config.yaml"), "version: 1\nauto_commit: false\n");
    await seed(target, true);
    const before = value(await log(vault));
    const dirty = `${draft(target)}\nUncommitted target note.\n`;
    writeFileSync(abs(target), dirty);
    fault.path = abs(a);
    expect((await approve()).ok).toBe(false);
    writeFileSync(abs(target), draft(target));
    expect((await resolve("not-landed")).ok).toBe(false);
    writeFileSync(abs(target), dirty);
    expect((await resolve("not-landed")).ok).toBe(true);
    expect(bytes(target)).toBe(dirty);
    fault.path = abs(b);
    expect((await approve()).ok).toBe(false);
    writeFileSync(abs(b), fault.intended);
    expect(value(await resolve("landed")).commit).toBeUndefined();
    expect(await status()).toBe("ratified");
    expect(value(await log(vault))).toEqual(before);
  });

  it("refuses a damaged original before the first write", async () => {
    await seed();
    const damaged = Buffer.concat([Buffer.from(draft(b)), Buffer.from([0xff])]);
    writeFileSync(abs(b), damaged);
    const before = value(await log(vault));
    expect(await approve()).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("invalid UTF-8") },
    });
    expect(await status()).toBe("pending");
    expect(value(await log(vault))).toEqual(before);
    expect(readFileSync(abs(b))).toEqual(damaged);
    expect(existsSync(abs(target))).toBe(false);
    expect(bytes(a)).toBe(draft(a));
  });

  it.each(["landed", "not-landed"] as const)(
    "refuses %s when damaged UTF-8 would decode to a matching replacement character",
    async (resolution) => {
      await seed();
      const original = `${draft(b)}Label \uFFFD\n`;
      writeFileSync(abs(b), original);
      fault.path = abs(b);
      expect((await approve()).ok).toBe(false);
      const expected = resolution === "landed" ? fault.intended : original;
      if (resolution === "not-landed") {
        writeFileSync(abs(a), draft(a));
        unlinkSync(abs(target));
      }
      const [left, right] = expected.split("\uFFFD");
      const damaged = Buffer.concat([Buffer.from(left), Buffer.from([0xff]), Buffer.from(right)]);
      writeFileSync(abs(b), damaged);
      expect(bytes(b)).toBe(expected);
      const before = value(await log(vault));
      expect((await resolve(resolution)).ok).toBe(false);
      expect(await status()).toBe("applying");
      expect(value(await log(vault))).toEqual(before);
      expect(readFileSync(abs(b))).toEqual(damaged);
      writeFileSync(abs(b), expected);
      expect((await resolve(resolution)).ok).toBe(true);
    },
  );

  it("rejects a corrupt version set instead of using an earlier attempt or legacy fallback", async () => {
    await seed();
    fault.path = abs(b);
    expect((await approve()).ok).toBe(false);
    writeFileSync(abs(b), fault.intended);
    appendFileSync(
      stagedActionsPath(vault),
      `${JSON.stringify({ id, status: "applying", merge_versions: [{ path: a, before: "wrong" }] })}\n`,
    );
    expect((await resolve("landed")).ok).toBe(false);
    expect((await resolve("not-landed")).ok).toBe(false);
    expect(await status()).toBe("applying");
  });

  it("retains the landed checks for a legacy merge and never guesses its preimages", async () => {
    await seed();
    fault.path = abs(b);
    expect((await approve()).ok).toBe(false);
    appendFileSync(
      stagedActionsPath(vault),
      `${JSON.stringify({ id, status: "applying", ratified_by: human })}\n`,
    );
    expect((await resolve("landed")).ok).toBe(false);
    expect((await resolve("not-landed")).ok).toBe(false);
    writeFileSync(abs(b), fault.intended);
    expect((await resolve("landed")).ok).toBe(true);
    expect(await status()).toBe("ratified");
  });

  it("does not mistake an unreadable target for one that never existed", async () => {
    await seed();
    mkdirSync(abs(target));
    const before = value(await log(vault));
    expect((await approve()).ok).toBe(false);
    expect(await status()).toBe("pending");
    expect(value(await log(vault))).toEqual(before);
    expect(bytes(a)).toBe(draft(a));
    expect(bytes(b)).toBe(draft(b));
  });

  it("cannot mark a completely landed, separately committed merge as not-landed", async () => {
    await seed();
    fault.path = abs(b);
    expect((await approve()).ok).toBe(false);
    writeFileSync(abs(b), fault.intended);
    value(await commit(vault, [a, b, target], "completed after interruption", "human:operator"));
    const before = value(await log(vault));
    expect((await resolve("not-landed")).ok).toBe(false);
    expect(value(await resolve("landed")).commit).toBeUndefined();
    expect(value(await log(vault))).toEqual(before);
  });
});
