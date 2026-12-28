// Synthetic observations only. No product implementation, contract labels or
// alert policies in the recorder. The incumbent sees the same direct citation.
import { mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { vi } from "vitest";
import { listBoard } from "../../src/board/board.js";
import { isConfiguredPrincipal } from "../../src/board/principals.js";
import type { Result } from "../../src/frontmatter/types.js";
import { vaultTensionBlast, vaultTensionLog } from "../../src/tools/curation.js";
import { vaultAssert, vaultConsolidate } from "../../src/tools/positions.js";
import { vaultRead } from "../../src/tools/read.js";
import { vaultReceipt } from "../../src/tools/receipt.js";
import { vaultSearch } from "../../src/tools/search.js";
import { vaultRatify } from "../../src/tools/staged-actions.js";
import { vaultSupersede, vaultWrite } from "../../src/tools/write.js";
import { loadConfig } from "../../src/utils/config.js";
import { cleanupVault } from "../helpers/temp-vault.js";

export const episodes = [
  "stable",
  "typo",
  "typo-pin",
  "shorter",
  "shorter-pin",
  "external",
  "other-plan",
  "metadata",
  "expiry",
  "ttl",
  "replacement",
  "objection",
  "proposed",
  "approved",
  "repeat",
  "known",
  "conflict",
  "background",
  "combined",
  "reverted",
] as const;
export type Episode = (typeof episodes)[number];

const terms = "policy/terms.md";
const decision = "support/atlas.md";
const context = "policy/context.md";
const initial = "Atlas pilot orders qualify for 30 days. Enterprize orders qualify for 60 days.";
const shorter = initial.replace("30 days", "14 days");
const grant = { read: ["*"], write: ["*"], promote: true, ratify: true };
const operator = { user: "human:jo", roleName: "owner", role: grant };
const author = { ...operator, user: "human:asha" };
const ops = { ...operator, user: "human:li" };
const field = {
  ...operator,
  user: "human:dev",
  role: { ...grant, ratify: false, proposeOnly: true },
};
const runId = "atlas-promise";

function value<T>(result: Result<T>): T {
  if (!result.ok) throw result.error;
  return result.value;
}

function at(day: string, hour = 10) {
  vi.setSystemTime(new Date(`2026-${day}T${hour}:00:00.000Z`));
}

// Separate design controls. This tests today's raw YAML round trip and
// primitives, without registering a board adapter or an enrollment tool.
export async function inspectEnrollment() {
  const root = mkdtempSync(join(tmpdir(), "daftari-547-controls-"));
  const record = "reviews/atlas.md";
  const narrow = {
    ...author,
    role: { ...grant, read: ["support"], write: [], promote: false, ratify: false },
  };
  try {
    at("03-25");
    mkdirSync(join(root, ".daftari"));
    writeFileSync(
      join(root, ".daftari/config.yaml"),
      'version: 1\nauto_commit: false\nprincipals: ["human:asha"]\n',
    );
    const config = value(loadConfig(root));
    const write = async (path: string, body: string, extra: Record<string, unknown> = {}) =>
      value(
        await vaultWrite(
          root,
          {
            path,
            body,
            agent: operator.user,
            frontmatter: {
              title: path,
              domain: "accumulation",
              collection: path.split("/")[0],
              created: "2026-03-25",
              status: "canonical",
              confidence: "high",
              provenance: "direct",
              sources: [],
              ...extra,
            },
          },
          operator,
        ),
      );
    await write(terms, initial, { valid_until: "2026-05-01" });
    await write(decision, "Support may promise 30 days for an Atlas pilot order.");
    const published = value(await vaultRead(root, decision, narrow));
    const evidence = value(await vaultRead(root, terms, author));
    const enrollment = {
      owner: author.user,
      review_by: "2026-04-01",
      decision: { path: decision, version: published.version },
      relies_on: [
        { path: terms, version: evidence.version, open_tensions: [], pin_revision: false },
      ],
    };
    await write(record, "Review Atlas eligibility.", { decision_evidence: enrollment });
    await write(record, "Review Atlas eligibility and scope.");
    const saved = value(await vaultRead(root, record, operator));
    const after = value(await vaultRead(root, decision, narrow));
    const hits = value(await vaultSearch(root, { query: "Atlas" }, narrow)).hits;
    const reviewDue = () => new Date().toISOString().slice(0, 10) >= enrollment.review_by;
    at("03-31");
    const reviewDueBefore = reviewDue();
    at("04-01");
    const onDate = value(await vaultRead(root, terms, operator));
    const afterTransfer = await vaultRead(root, terms, narrow);
    unlinkSync(join(root, terms));
    return {
      rawPreserved: isDeepStrictEqual(saved.raw.decision_evidence, enrollment),
      ownerConfigured: isConfiguredPrincipal(config, enrollment.owner),
      rulingUnchanged: after.version === published.version,
      restrictedReaderSeesRecord:
        (await vaultRead(root, record, narrow)).ok || hits.some((h) => h.path === record),
      publicContainsTermsPath: JSON.stringify([after, hits]).includes(terms),
      ownerCanReadBefore: !!evidence.version,
      ownerCanReadAfterTransfer: afterTransfer.ok,
      operatorCanReadRemovedEvidence: (await vaultRead(root, terms, operator)).ok,
      reviewDueBefore,
      reviewDueOnDate: reviewDue(),
      termsExpiredOnDate: onDate.validity?.state === "expired",
    };
  } finally {
    cleanupVault(root);
  }
}

async function snapshot(root: string) {
  const board = async (path: string) =>
    (await listBoard(root, operator, { document: path })).all
      .filter((f) => f.disposition !== "resolved" && f.disposition !== "dismissed")
      .map((f) => ({ key: f.identity_key, fp: f.fingerprint, check: f.check }));
  const receipt = value(await vaultReceipt(root, { paths: [terms] }, operator));
  const source = value(await vaultRead(root, terms, operator));
  const commitment = value(await vaultRead(root, decision, operator));
  const blast = value(await vaultTensionBlast(root, { document: terms }, operator));
  const item = receipt.sources[0];
  if (item.version !== source.version) throw new Error("source changed during snapshot");
  return {
    decisionVersion: commitment.version,
    version: item.version,
    superseded: item.status === "superseded" || item.currentSource !== null,
    expired: source.validity?.state === "expired",
    tensions: item.tensions.map((t) => t.id).filter((id): id is string => !!id),
    flags: receipt.summary.flags,
    linked: blast.downstream.some((entry) => entry.path === decision),
    decisionBoard: await board(decision),
    termsBoard: await board(terms),
    brokenInputs:
      commitment.upstream_staleness?.edges
        .filter((e) => e.staleness === "pending-broken")
        .map((e) => e.unit) ?? [],
  };
}

type BoardRows = Awaited<ReturnType<typeof snapshot>>["termsBoard"];
function boardDelta(before: BoardRows, after: BoardRows) {
  return after
    .filter((f) => !before.some((b) => b.key === f.key && b.fp === f.fp))
    .map((f) => f.check)
    .sort();
}

export async function observe(id: Episode) {
  const root = mkdtempSync(join(tmpdir(), "daftari-547-"));
  try {
    mkdirSync(join(root, ".daftari"));
    writeFileSync(join(root, ".daftari/config.yaml"), "version: 1\nauto_commit: false\n");
    const file = join(root, terms);
    const write = async (path: string, body: string, overrides: Record<string, unknown> = {}) =>
      value(
        await vaultWrite(
          root,
          {
            path,
            body: `${body}\n`,
            agent: author.user,
            run_id: path === decision ? runId : undefined,
            frontmatter: {
              title: path,
              collection: path.split("/")[0],
              domain: "accumulation",
              status: "canonical",
              confidence: "high",
              provenance: "direct",
              created: "2026-03-25",
              sources: path === decision ? [terms] : [],
              positions: [],
              ...overrides,
            },
          },
          author,
        ),
      );
    const support = {
      path: terms,
      agent: author.user,
      stance: "assert",
      confidence: "high",
      statement: "The pilot is eligible.",
    };
    const dispute = {
      ...support,
      stance: "dispute",
      statement: "Ops removed the pilot from eligibility.",
    };
    const oppose = (actor: typeof ops) =>
      vaultAssert(root, { ...dispute, agent: actor.user }, actor);
    at("03-25");
    await write(
      terms,
      initial,
      id === "expiry" ? { valid_until: "2026-04-01" } : id === "ttl" ? { ttl_days: 3 } : {},
    );
    if (["objection", "approved", "proposed", "known", "repeat"].includes(id)) {
      value(await vaultAssert(root, support, author));
      if (id === "known" || id === "repeat") value(await oppose(ops));
      if (id === "repeat")
        value(
          await vaultConsolidate(
            root,
            { ...support, agent: operator.user, resolve_tensions: "dissent" },
            operator,
          ),
        );
    }
    if (id === "background" || id === "combined" || id === "conflict") {
      await write(
        context,
        id === "background" ? "Team directory" : "Atlas pilot orders are excluded.",
      );
    }
    at("03-25", 11);
    value(await vaultRead(root, terms, author, runId));
    if (id === "background") value(await vaultRead(root, context, author, runId));
    at("03-25", 12);
    await write(decision, "Support may promise 30 days for an Atlas pilot order.");
    const before = await snapshot(root);

    at("03-29");
    switch (id) {
      case "typo":
      case "typo-pin":
        await write(terms, initial.replace("Enterprize", "Enterprise"));
        break;
      case "shorter":
      case "shorter-pin":
      case "combined":
        await write(terms, shorter);
        break;
      case "external":
      case "reverted": {
        const raw = readFileSync(file, "utf8");
        writeFileSync(file, raw.replace(initial, shorter));
        if (id === "reverted") writeFileSync(file, raw);
        break;
      }
      case "other-plan":
        await write(terms, initial.replace("60 days", "90 days"));
        break;
      case "metadata":
        await write(terms, initial, { tags: ["launch"] });
        break;
      case "replacement": {
        const successor = "policy/replacement.md";
        await write(successor, shorter);
        value(
          await vaultSupersede(
            root,
            { old_path: terms, new_path: successor, agent: operator.user },
            operator,
          ),
        );
        break;
      }
      case "objection":
        value(await oppose(ops));
        break;
      case "repeat":
        value(await oppose({ ...ops, user: field.user }));
        break;
      case "proposed":
      case "approved": {
        const proposed = value(await oppose(field));
        if (!proposed.staged_id) throw new Error("expected a pending objection");
        if (id === "approved")
          value(
            await vaultRatify(
              root,
              { id: proposed.staged_id, principal: operator.user, decision: "approve" },
              operator,
            ),
          );
        break;
      }
      case "background":
        await write(context, "New team directory");
        break;
      case "stable":
      case "expiry":
      case "ttl":
      case "known":
      case "conflict":
        break;
    }
    if (id === "combined" || id === "conflict") {
      value(
        await vaultTensionLog(
          root,
          {
            kind: "factual",
            title: "Atlas eligibility",
            agent: ops.user,
            sourceA: terms,
            sourceB: context,
            claimA: "Atlas orders qualify.",
            claimB: "Atlas orders are excluded.",
          },
          ops,
        ),
      );
    }
    at("04-01");
    const after = await snapshot(root);
    return {
      id,
      pinned: id === "typo-pin" || id === "shorter-pin",
      linked: before.linked && after.linked,
      decisionChanged: before.decisionVersion !== after.decisionVersion,
      revised: before.version !== after.version,
      expired: !before.expired && after.expired,
      superseded: !before.superseded && after.superseded,
      newDisputes: after.tensions.filter((x) => !before.tensions.includes(x)).length,
      decisionBoard: boardDelta(before.decisionBoard, after.decisionBoard),
      termsBoard: boardDelta(before.termsBoard, after.termsBoard),
      receiptFlags: after.flags.filter((x) => !before.flags.includes(x)).sort(),
      brokenInputs: after.brokenInputs,
    };
  } finally {
    cleanupVault(root);
  }
}
