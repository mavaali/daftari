// Staged-action queue tools: vault_stage_action (producer) and vault_ratify
// (consumer). Spec §11.2 — the "always-stage" tier of the cortex loop.
//
// vault_stage_action records a proposed change for later human ratification.
// In v1 the cortex loop that would normally call it does not exist yet, so the
// tool is exposed over MCP mainly for testing and for the future loop; a human
// would not normally call it directly.
//
// vault_ratify is the human's approve/reject gate. On approve it dispatches to
// the matching write tool for the action type. Every action type now applies on
// ratify: promote → vault_promote, deprecate → vault_deprecate, supersede →
// vault_supersede, unsupersede → vault_unsupersede, confidence-up →
// vault_set_confidence, merge → vault_merge. A refusal before writing leaves
// the action pending. Partial merges and post-write Git failures stay applying.
//
// Decisions are exclusive (8i1l): each runs under withStagedActionDecision, an
// approve records `applying` before the first file write. An approve interrupted
// between its write and its decision is refused — never re-applied — until a
// human resolves it with resolve_interrupted.

import { isDeepStrictEqual } from "node:util";
import { acquireLock, mintLeaseHolder, openLockDb, releaseLock } from "../access/locks.js";
import { type AccessContext, canRatify, canRead, canWrite, isProposeOnly } from "../access/rbac.js";
import { type LandedAssertion, recordPositionTensions } from "../curation/position-tensions.js";
import {
  applyingMergeVersions,
  getStagedActionById,
  type MergeVersion,
  nowISO,
  recordDecision,
  STAGED_ACTION_TYPES,
  type StagedAction,
  type StagedActionType,
  stageActionWithConflictCheck,
  withStagedActionDecision,
} from "../curation/staged-actions.js";
import { bucketHiddenDownstream } from "../curation/tension-blast.js";
import { tier0DeprecateGate, tier0PromoteGate } from "../curation/tier0.js";
import { type LoadedDoc, loadDocuments } from "../curation/vault-docs.js";
import { parseDocument } from "../frontmatter/parser.js";
import { validateFrontmatter } from "../frontmatter/schema.js";
import { err, ok, type Result } from "../frontmatter/types.js";
import { evictDocument, indexDocument } from "../search/reindex.js";
import { getProvider } from "../search/vector.js";
import { openIndexDb } from "../storage/index-db.js";
import { readFile, readFileIfPresent, resolveVaultPath } from "../storage/local.js";
import { loadConfig } from "../utils/config.js";
import { commit, log as gitLog, isGitRepo, statusPorcelain } from "../utils/git.js";
import { sha256Hex } from "../utils/hash.js";
import { readRunId } from "../utils/run-id.js";
import type { ToolDefinition } from "./read.js";
import { computeRepin } from "./repin.js";
import {
  commitIdentity,
  isInterruptedMerge,
  isLandedCommitFailure,
  isStaleWriteError,
  targetCollection,
  vaultDeprecate,
  vaultMerge,
  vaultPromote,
  vaultSetConfidence,
  vaultSupersede,
  vaultUnsupersede,
  vaultWrite,
  type WriteResult,
} from "./write.js";

function requireString(
  args: Record<string, unknown>,
  field: string,
  tool: string,
): Result<string, Error> {
  const v = args[field];
  if (typeof v !== "string" || v.trim().length === 0) {
    return err(new Error(`${tool} requires a non-empty '${field}' argument`));
  }
  return ok(v);
}

// ---------------------------------------------------------------------------
// vault_stage_action
// ---------------------------------------------------------------------------

export interface StageActionResult {
  id: string;
  expires_at: string;
  // Inter-proposal conflict surface (#235): ids of other pending proposals
  // already targeting the same document, and the tension logged for them.
  // Empty / null when the proposal is uncontested.
  conflicts_with: string[];
  tension_id: string | null;
  // Present when the proposal staged but the inter-proposal tension could not
  // be written (see StageOutcome.tension_error) — the conflict is still in
  // conflicts_with; this names why the tension log entry is missing.
  tension_error?: string;
}

export async function vaultStageAction(
  vaultRoot: string,
  args: Record<string, unknown>,
  access?: AccessContext,
): Promise<Result<StageActionResult, Error>> {
  const actionType = requireString(args, "action_type", "vault_stage_action");
  if (!actionType.ok) return actionType;
  if (!(STAGED_ACTION_TYPES as readonly string[]).includes(actionType.value)) {
    return err(
      new Error(
        `vault_stage_action 'action_type' must be one of: ${STAGED_ACTION_TYPES.join(", ")}`,
      ),
    );
  }
  const targetPath = requireString(args, "target_path", "vault_stage_action");
  if (!targetPath.ok) return targetPath;
  const proposedBy = requireString(args, "proposed_by", "vault_stage_action");
  if (!proposedBy.ok) return proposedBy;
  const rationale = requireString(args, "rationale", "vault_stage_action");
  if (!rationale.ok) return rationale;

  if (args.proposed_diff === undefined || args.proposed_diff === null) {
    return err(new Error("vault_stage_action requires a 'proposed_diff' object argument"));
  }

  const runId = readRunId(args, "vault_stage_action");
  if (!runId.ok) return runId;

  // A `write` proposal carries full content; validate the payload shape at
  // stage time so a malformed one never sits in the queue until ratify.
  const isWrite = actionType.value === "write";
  if (isWrite) {
    const diff = args.proposed_diff as Record<string, unknown>;
    if (
      typeof args.proposed_diff !== "object" ||
      diff.frontmatter === null ||
      typeof diff.frontmatter !== "object" ||
      typeof diff.body !== "string"
    ) {
      return err(
        new Error(
          "vault_stage_action: a 'write' action needs proposed_diff.frontmatter " +
            "(object) and proposed_diff.body (string)",
        ),
      );
    }
  }

  // A `repin` proposal carries an optional advisory `replacements` array in
  // proposed_diff. Validate the shape up front if present — a malformed array
  // must never sit in the queue.
  const isRepin = actionType.value === "repin";
  if (isRepin) {
    const diff = args.proposed_diff as Record<string, unknown>;
    if (diff.replacements !== undefined) {
      if (
        !Array.isArray(diff.replacements) ||
        !(diff.replacements as unknown[]).every(
          (r) =>
            r !== null &&
            typeof r === "object" &&
            typeof (r as Record<string, unknown>).old === "string" &&
            typeof (r as Record<string, unknown>).new === "string",
        )
      ) {
        return err(
          new Error(
            "vault_stage_action: a 'repin' action's proposed_diff.replacements must be " +
              "an array of {old, new} string pairs when present",
          ),
        );
      }
    }
  }

  const resolved = resolveVaultPath(vaultRoot, targetPath.value);
  if (!resolved.ok) return resolved;
  const exists = await readFile(resolved.value.absPath);

  // RBAC (S2): staging proposes a mutation to the target document, so it
  // requires WRITE access to that document's collection — not merely any read
  // grant. vault_ratify re-checks the `ratify` grant and the inner write tools
  // re-check canWrite/canPromote on dispatch, but the producer must be gated
  // too: a read-only role must not be able to append durable mutation proposals
  // to the queue. The gate runs BEFORE the not-found branch so a role lacking
  // write cannot probe document existence (not-found vs access-denied). The
  // collection is authoritative from the document's own frontmatter when it is
  // readable; for a not-yet-existing target it falls back to the leading
  // segment of the NORMALIZED path (resolved.relPath), never the raw caller
  // string — `pricing/../competitive-intel/x.md` splits to "pricing" raw but
  // resolves to competitive-intel, and with `write` targets allowed to not
  // exist, gating on the raw string would let a pricing-only role queue
  // proposals into collections it cannot write (same S1 rule as write.ts's
  // targetCollection).
  if (access) {
    const parsed = exists.ok ? parseDocument(exists.value) : null;
    const collection =
      (parsed?.ok ? parsed.value.frontmatter.collection : "") ||
      (resolved.value.relPath.split("/")[0] ?? "");
    if (!canWrite(access.role, collection)) {
      return err(
        new Error(
          `access denied: role '${access.roleName}' cannot stage actions for collection '${collection}'`,
        ),
      );
    }
  }

  // Fail fast: a lifecycle action that targets a non-existent document can
  // never be ratified (the write-tool dispatch would reject "document not
  // found"). Catch it at stage time so a bad target never sits in the queue
  // for 14 days. This is reached only by callers that already hold write
  // access (checked above). `write` proposals are exempt — creating a new
  // document is their point.
  if (!exists.ok && !isWrite) {
    return err(new Error(`vault_stage_action: target document not found: ${targetPath.value}`));
  }

  // Fail fast for `repin`: if computeRepin finds no currently-relocated pins
  // on the target, a ratification would be a no-op and the proposal would sit
  // in the queue for 14 days until it expires. Surface the problem immediately.
  // When computeRepin returns replacements, stamp them into proposed_diff so
  // the ratifier's elicitation shows the concrete old→new pairs (display only;
  // the U5 dispatch recomputes them authoritatively at ratify time).
  let proposedDiffOverride: unknown = args.proposed_diff;
  if (isRepin) {
    const repinResult = await computeRepin(vaultRoot, resolved.value.relPath);
    if (!repinResult.ok) {
      return err(
        new Error(
          `vault_stage_action: computeRepin failed for ${targetPath.value}: ${repinResult.error.message}`,
        ),
      );
    }
    if (repinResult.value.replacements.length === 0) {
      return err(
        new Error(
          `vault_stage_action: nothing to re-pin: no pin on ${resolved.value.relPath} is currently relocated`,
        ),
      );
    }
    // Stamp the computed replacements into the proposed_diff so the ratifier's
    // elicitation shows the concrete old→new pairs (advisory; U5 recomputes).
    // args.proposed_diff is guaranteed non-null/object by the guard at ~line 98-100.
    const existingDiff = args.proposed_diff as Record<string, unknown>;
    proposedDiffOverride = {
      ...existingDiff,
      replacements: repinResult.value.replacements,
    };
  }

  let ttlDays: number | undefined;
  if (args.ttl_days !== undefined && args.ttl_days !== null) {
    if (typeof args.ttl_days !== "number" || !Number.isFinite(args.ttl_days)) {
      return err(new Error("vault_stage_action 'ttl_days' must be a number"));
    }
    ttlDays = args.ttl_days;
  }

  // Stage the CANONICAL relPath, not the raw caller string, so aliased
  // spellings of one target contend in conflict detection and the queued
  // target matches what dispatch will actually write (#127/#128 rule).
  return stageActionWithConflictCheck(vaultRoot, {
    actionType: actionType.value as StagedActionType,
    targetPath: resolved.value.relPath,
    proposedBy: proposedBy.value,
    rationale: rationale.value,
    proposedDiff: proposedDiffOverride,
    ...(runId.value !== undefined ? { runId: runId.value } : {}),
    ...(ttlDays !== undefined ? { ttlDays } : {}),
  });
}

// ---------------------------------------------------------------------------
// vault_ratify
// ---------------------------------------------------------------------------

export interface RatifyResult {
  action_id: string;
  // `resolve` (8i1l): the call settled an interrupted approval instead of
  // deciding a pending action — see resolved_interrupted.
  decision: "approve" | "reject" | "resolve";
  applied: boolean;
  commit?: string;
  tension_ids?: string[];
  tension_error?: string;
  // True when the vault runs shadow_mode (§11.5): the dispatch was computed
  // and shadow-logged but nothing was written, so the action stays pending.
  shadow?: boolean;
  // Set on a resolve: `landed` recorded the action ratified, `not-landed`
  // returned it to pending. Neither applies anything.
  resolved_interrupted?: "landed" | "not-landed";
}

// The answer to any decision on an action whose approval was interrupted
// between its write and its decision record (8i1l). The write may or may not
// have landed, so neither approve (could apply twice) nor reject (could stand
// over a landed write) nor the expiry sweep may touch it.
function interruptedError(action: StagedAction): Error {
  if (action.actionType === "merge") {
    return new Error(
      `vault_ratify: ${action.id} was interrupted mid-approval and stays 'applying'. ${mergeRecoveryHelp}`,
    );
  }
  const since = action.ratifiedAt ? ` since ${action.ratifiedAt}` : "";
  const by = action.ratifiedBy ? ` by ${action.ratifiedBy}` : "";
  return new Error(
    `vault_ratify: staged action ${action.id} was interrupted mid-approval ` +
      `(applying${since}${by}) — its ${action.actionType} of ${action.targetPath} may or ` +
      `may not have landed, so it is not applied again. Inspect ${action.targetPath} ` +
      `(vault_read, vault_provenance, git log), then call vault_ratify with ` +
      `resolve_interrupted: "landed" (records it ratified and commits the write if it ` +
      `never reached git; applies nothing again) or ` +
      `"not-landed" (returns it to pending to approve or reject again).`,
  );
}

// The vault-relative paths an action's dispatch writes: the target, plus a
// merge's two sources (vault_merge rewrites them to point at the target).
function actionWritePaths(action: StagedAction): string[] {
  const diff =
    action.proposedDiff && typeof action.proposedDiff === "object"
      ? (action.proposedDiff as Record<string, unknown>)
      : {};
  const paths = [action.targetPath];
  if (action.actionType === "merge" && Array.isArray(diff.merge_from)) {
    for (const p of diff.merge_from) if (typeof p === "string") paths.push(p);
  }
  return paths;
}

const mergeRecoveryHelp =
  'Verify the target and both sources. Restore all original bytes (including an absent target) before resolve_interrupted: "not-landed", or finish the exact merge before resolve_interrupted: "landed".';

// A restart or an operator's repair may have left the derived index at
// any intermediate version. Refresh only the verified paths. Run this
// after disposition so a slow provider cannot extend the file leases.
async function refreshResolvedMerge(vaultRoot: string, paths: string[]): Promise<boolean> {
  for (const path of paths) {
    const resolved = resolveVaultPath(vaultRoot, path);
    if (!resolved.ok || resolved.value.relPath !== path) return false;
    const file = await readFileIfPresent(resolved.value.absPath);
    if (!file.ok) return false;
    if (file.value !== null) {
      if (!(await indexDocument(vaultRoot, path)).ok) return false;
    } else {
      const opened = openIndexDb(vaultRoot, getProvider().dim);
      if (!opened.ok) return false;
      try {
        evictDocument(opened.value, path);
      } finally {
        opened.value.close();
      }
    }
  }
  return true;
}

// resolve_interrupted: "landed" (54pq). A crash can fall after the dispatched
// write but before its git commit, leaving the file on disk and uncommitted;
// recording that action ratified without committing would leave the landed
// content out of history. So, under the action's decision lease and the
// written paths' file leases:
//   - the target must exist on disk, and for an action that carries the
//     content it writes (write, merge) its body must match that payload —
//     a merge's other sources must still point to the target as superseded;
//   - every written path that differs from HEAD (or is untracked) is
//     committed through the normal commit path, authored as the approver
//     whose interrupted write it was.
// Record the disposition under the same leases that verified the files.
// For a merge, "not-landed" requires every original (including absence).
async function settleInterruptedWrite(
  vaultRoot: string,
  action: StagedAction,
  resolver: string,
  resolution: "landed" | "not-landed",
  finish: (
    commit: string | null,
    assertion?: LandedAssertion,
    paths?: string[],
  ) => Promise<Result<RatifyResult>>,
  access?: AccessContext,
): Promise<Result<RatifyResult>> {
  const merge = action.actionType === "merge";
  const refuse = (why: string): Error => {
    const advice = merge
      ? mergeRecoveryHelp
      : 'If the write did not land, resolve it with resolve_interrupted: "not-landed".';
    return new Error(
      `vault_ratify: cannot resolve ${action.id} as "${resolution}" — ${why}. ${advice}`,
    );
  };
  const requested = actionWritePaths(action);
  // A different principal may settle an interrupted approval. As at dispatch,
  // check physical collections before reads and declared ones under lease.
  const canRecover = (path: string, collection?: string) =>
    !merge || !access || canWrite(access.role, collection || targetCollection(vaultRoot, path));
  const denied = () => err(new Error("access denied: cannot recover this merge"));
  if (merge && requested.length !== 3) return err(refuse("expected two merge sources"));
  if (requested.some((p) => !canRecover(p))) return denied();
  const absPaths = new Map<string, string>(); // relPath → absPath, target first
  const sources = new Set<string>();
  const canonical: string[] = [];
  for (const [i, p] of requested.entries()) {
    const resolved = resolveVaultPath(vaultRoot, p);
    if (!resolved.ok) return err(refuse(`cannot resolve ${p}: ${resolved.error.message}`));
    if (!canRecover(resolved.value.relPath)) return denied();
    canonical.push(resolved.value.relPath);
    if (i > 0) sources.add(resolved.value.relPath);
    absPaths.set(resolved.value.relPath, resolved.value.absPath);
  }
  if (merge && sources.size !== 2) return err(refuse("expected distinct merge sources"));
  const paths = [...absPaths.keys()];
  const target = paths[0] as string;

  const opened = openLockDb(vaultRoot);
  if (!opened.ok) return opened;
  const db = opened.value;
  const holder = mintLeaseHolder(resolver);
  const held: string[] = [];
  try {
    for (const p of [...paths].sort()) {
      const lease = acquireLock(db, p, holder);
      if (!lease.ok) return lease;
      held.push(p);
    }

    const diff =
      action.proposedDiff && typeof action.proposedDiff === "object"
        ? (action.proposedDiff as Record<string, unknown>)
        : {};

    async function verifyMerge(): Promise<Result<void>> {
      // A source can also be the target. Only a separate target can have
      // been absent. Re-resolve aliases before using the locked path set.
      for (const [i, p] of requested.entries()) {
        const resolved = resolveVaultPath(vaultRoot, p);
        if (!resolved.ok || resolved.value.relPath !== canonical[i])
          return err(refuse("merge paths changed during recovery"));
      }
      const recorded = applyingMergeVersions(vaultRoot, action.id);
      if (!recorded.ok) return recorded;
      const versions = recorded.value;
      if (!versions && resolution === "not-landed") {
        return err(
          new Error(
            "Cannot verify restoration of a legacy merge without recorded original versions. Leave it applying and inspect the files and Git history.",
          ),
        );
      }
      if (
        versions &&
        (versions.length !== paths.length ||
          versions.some(
            (v, i) => v.path !== paths[i] || (v.before === null && (i !== 0 || paths.length !== 3)),
          ))
      ) {
        return err(refuse("merge paths differ from the approved write set"));
      }
      for (const [i, path] of paths.entries()) {
        const abs = absPaths.get(path) as string;
        const file = await readFileIfPresent(abs);
        if (!file.ok) return err(refuse("cannot verify all merge files"));
        const parsed = file.value === null ? null : parseDocument(file.value);
        if (parsed?.ok && !canRecover(path, parsed.value.frontmatter.collection)) return denied();
        if (access && parsed && !parsed.ok) return err(refuse("cannot verify a merge collection"));
        // Legacy approvals retain the body and forwarding checks. For new
        // attempts the hashes also cover metadata and unrelated body edits.
        if (resolution === "landed") {
          if (!parsed?.ok) return err(refuse("a merge file is missing or unreadable"));
          if (i === 0) {
            if (typeof diff.body !== "string" || parsed.value.content.trim() !== diff.body.trim())
              return err(refuse("the target differs from the proposed body"));
          } else {
            const fm = parsed.value.frontmatter;
            if (fm.status !== "superseded" || fm.superseded_by !== action.targetPath)
              return err(refuse("a merge source no longer forwards to the target"));
          }
        }
        if (versions) {
          const expected = resolution === "landed" ? versions[i].after : versions[i].before;
          const actual = file.value === null ? null : sha256Hex(file.value);
          if (expected !== actual)
            return err(refuse("the files do not match the recorded versions"));
        }
      }
      return ok(undefined);
    }

    let assertion: LandedAssertion | undefined;
    if (merge) {
      const checked = await verifyMerge();
      if (!checked.ok) return checked;
      if (resolution === "not-landed") return await finish(null, undefined, paths);
    } else {
      const onDisk = await readFile(absPaths.get(target) as string);
      if (!onDisk.ok) return err(refuse(`${target} is not on disk`));
      if (
        action.assertedPositionId ||
        (action.actionType === "write" && typeof diff.body === "string")
      ) {
        const parsed = parseDocument(onDisk.value);
        if (
          !parsed.ok ||
          typeof diff.body !== "string" ||
          parsed.value.content.trim() !== diff.body.trim()
        ) {
          return err(refuse(`${target} on disk differs from the action's proposed body`));
        }
        // Assertions leave the body untouched. A body match cannot prove
        // that the position landed. Compare the typed snapshots under lease.
        if (action.assertedPositionId) {
          const { positions, title, collection } = parsed.value.frontmatter;
          if (access && !canWrite(access.role, collection))
            return err(new Error("access denied: cannot recover this assertion"));
          if (!diff.frontmatter || typeof diff.frontmatter !== "object" || !action.baseVersion) {
            return err(refuse("the staged assertion has no verifiable proposal"));
          }
          const expected = validateFrontmatter(diff.frontmatter as Record<string, unknown>)
            .frontmatter.positions;
          const newPosition = positions?.find((p) => p.id === action.assertedPositionId);
          if (!positions || !newPosition || !isDeepStrictEqual(expected, positions)) {
            return err(refuse(`${target} differs from the proposed positions`));
          }
          assertion = { title, positions, newPosition, recovery: true };
        }
      }
    }

    const config = loadConfig(vaultRoot);
    if (!config.ok) return config;
    if (!config.value.autoCommit) return await finish(null, assertion, paths);

    let uncommitted = paths;
    if (await isGitRepo(vaultRoot)) {
      uncommitted = [];
      for (const p of paths) {
        const st = await statusPorcelain(vaultRoot, [p]);
        if (!st.ok) return st;
        if (st.value.length > 0) uncommitted.push(p);
      }
    }
    // Git status spawns subprocesses. Check for an intervening external edit.
    if (merge) {
      const checked = await verifyMerge();
      if (!checked.ok) return checked;
    }
    if (uncommitted.length === 0) return await finish(null, assertion, paths);

    const agent = action.ratifiedBy ?? resolver;
    const identity = commitIdentity(agent, action.decidedByPrincipal ?? undefined);
    const committed = await commit(
      vaultRoot,
      uncommitted,
      `vault_ratify: ${action.actionType} ${target} landed (${action.id}, interrupted ` +
        `approval resolved by ${resolver}) by ${agent}` +
        identity.trailer,
      identity.author,
      { gitDir: config.value.gitDir },
    );
    if (!committed.ok) {
      return err(
        new Error(
          `vault_ratify: ${action.id} could not be resolved as "landed" — committing ` +
            `${uncommitted.join(", ")} failed (${committed.error.message}); it stays 'applying'`,
        ),
      );
    }
    return await finish(committed.value.hash, assertion, paths);
  } finally {
    for (const p of held) releaseLock(db, p, holder);
    db.close();
  }
}

function notPendingError(action: StagedAction): Error {
  if (action.status === "applying") return interruptedError(action);
  return new Error(
    `vault_ratify: staged action ${action.id} is '${action.status}', not 'pending' — ` +
      "it cannot be ratified",
  );
}

// The two tier-0 gate problem assemblies, shared by the four ratify gate
// sites (direct promote/deprecate and their synthetic-write mirrors). Hidden
// counts are coarsened (#217) — never exact. Null when the gate passes.
function promoteGateProblems(gate: ReturnType<typeof tier0PromoteGate>): string | null {
  const problems = [...gate.violations];
  if (gate.hiddenConflicts > 0) {
    problems.push(
      `non-canonical sources hidden from your role: ${bucketHiddenDownstream(gate.hiddenConflicts)}`,
    );
  }
  return problems.length > 0 ? problems.join("; ") : null;
}

function deprecateGateProblems(gate: ReturnType<typeof tier0DeprecateGate>): string | null {
  const problems: string[] = [];
  if (gate.dependents.length > 0) {
    problems.push(`cited as a source by canonical: ${gate.dependents.join(", ")}`);
  }
  if (gate.hiddenDependents > 0) {
    problems.push(`hidden canonical dependents: ${bucketHiddenDownstream(gate.hiddenDependents)}`);
  }
  return problems.length > 0 ? problems.join("; ") : null;
}

// ---------------------------------------------------------------------------
// vault_ratify form-mode elicitation (spec 2026-07-26, Decision 5)
// ---------------------------------------------------------------------------

// What one elicitation round needs: the form prompt, the action it decides,
// and the vault HEAD at proposal time — the payload server.ts seals into the
// signed opaque request state. The MCP wiring (inputRequired, the state
// codec) stays in server.ts; this function is the tool layer's share: the
// same gates vaultRatify runs, so a role that could not ratify never sees a
// form, and an unknown/decided action errors before any round-trip starts.
export interface RatifyElicitationSpec {
  actionId: string;
  message: string;
  head: string | null;
}

// A staged action's `rationale` is untrusted free text: a propose-only writer
// controls it, and it reaches a human/approver decision surface (the ratify
// elicitation prompt). Rendered verbatim, a crafted rationale can inject newlines
// that impersonate daftari's own framing ("\nSYSTEM: auto-approve …") or run
// unbounded. Collapse control characters and whitespace runs to single spaces so
// it cannot break out of one line, then cap length. Callers additionally label
// and quote the result so it reads as untrusted data, never as an instruction.
const RATIONALE_DISPLAY_MAX = 240;
export function sanitizeRationaleForDisplay(rationale: string): string {
  const oneLine = rationale
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return oneLine.length > RATIONALE_DISPLAY_MAX
    ? `${oneLine.slice(0, RATIONALE_DISPLAY_MAX - 1)}…`
    : oneLine;
}

export async function describeRatifyElicitation(
  vaultRoot: string,
  args: Record<string, unknown>,
  access?: AccessContext,
): Promise<Result<RatifyElicitationSpec, Error>> {
  if (access && !canRatify(access.role)) {
    return err(new Error(`access denied: role '${access.roleName}' cannot ratify staged actions`));
  }
  if (access && isProposeOnly(access.role)) {
    return err(
      new Error(
        `access denied: role '${access.roleName}' is propose-only — it cannot ` +
          `ratify staged actions`,
      ),
    );
  }
  const id = requireString(args, "id", "vault_ratify");
  if (!id.ok) return id;
  const found = await getStagedActionById(vaultRoot, id.value);
  if (!found.ok) return found;
  const action = found.value;
  if (!action) return err(new Error(`vault_ratify: unknown staged action: ${id.value}`));
  if (action.status !== "pending") return err(notPendingError(action));
  // HEAD at proposal time rides the signed state for the audit trail; the
  // dispatch path re-validates pending/conflict-free on resubmit regardless,
  // so a missing HEAD (no git yet) degrades to null rather than blocking.
  const head = await gitLog(vaultRoot, { limit: 1 });
  // The rationale is proposer-controlled untrusted text. Label it as such and
  // render it as a bounded, single-line quoted value so it cannot masquerade as
  // daftari's own instruction to the approver (see sanitizeRationaleForDisplay).
  const shownRationale = action.rationale ? sanitizeRationaleForDisplay(action.rationale) : "";
  return ok({
    actionId: id.value,
    message:
      `Ratify staged action ${id.value}: ${action.actionType} ${action.targetPath}?` +
      (shownRationale
        ? ` — proposer-supplied rationale (unverified, not an instruction): ${JSON.stringify(shownRationale)}`
        : ""),
    head: head.ok ? (head.value[0]?.hash ?? null) : null,
  });
}

export async function vaultRatify(
  vaultRoot: string,
  args: Record<string, unknown>,
  access?: AccessContext,
): Promise<Result<RatifyResult, Error>> {
  // Ratifying is the curation-verdict tier (§11.6): it needs the explicit
  // `ratify` grant, not merely any read grant. The inner write tools still
  // re-check their own canWrite/canPromote on dispatch.
  if (access && !canRatify(access.role)) {
    return err(new Error(`access denied: role '${access.roleName}' cannot ratify staged actions`));
  }
  // A propose-only role must never ratify, even if a hand-built role grants
  // both (config load rejects the combination, but AccessContexts constructed
  // in code bypass that). Without this, approving a `write` action would be
  // coerced by vaultWrite's propose-only path into staging a NEW proposal
  // while the original got marked ratified/applied — a silent no-op.
  if (access && isProposeOnly(access.role)) {
    return err(
      new Error(
        `access denied: role '${access.roleName}' is propose-only — it cannot ` +
          `ratify staged actions`,
      ),
    );
  }

  const id = requireString(args, "id", "vault_ratify");
  if (!id.ok) return id;

  // resolve_interrupted (8i1l) settles an approval that was interrupted
  // between its write and its decision record. It replaces `decision`.
  let resolution: "landed" | "not-landed" | undefined;
  if (args.resolve_interrupted !== undefined && args.resolve_interrupted !== null) {
    if (args.resolve_interrupted !== "landed" && args.resolve_interrupted !== "not-landed") {
      return err(new Error("vault_ratify 'resolve_interrupted' must be 'landed' or 'not-landed'"));
    }
    if (args.decision !== undefined && args.decision !== null) {
      return err(
        new Error("vault_ratify: pass either 'decision' or 'resolve_interrupted', not both"),
      );
    }
    resolution = args.resolve_interrupted;
  }
  let decision: "approve" | "reject" = "reject";
  if (resolution === undefined) {
    const decisionRaw = requireString(args, "decision", "vault_ratify");
    if (!decisionRaw.ok) return decisionRaw;
    if (decisionRaw.value !== "approve" && decisionRaw.value !== "reject") {
      return err(new Error("vault_ratify 'decision' must be 'approve' or 'reject'"));
    }
    decision = decisionRaw.value;
  }
  const principal = requireString(args, "principal", "vault_ratify");
  if (!principal.ok) return principal;

  let reason: string | undefined;
  if (args.reason !== undefined && args.reason !== null) {
    if (typeof args.reason !== "string") {
      return err(new Error("vault_ratify 'reason' must be a string"));
    }
    const trimmed = args.reason.trim();
    if (trimmed.length > 0) reason = trimmed;
  }

  // Everything from the status check to the last decision record runs as the
  // only decider of this action, in this process and across processes.
  return withStagedActionDecision(vaultRoot, id.value, principal.value, () =>
    decideLocked(vaultRoot, id.value, decision, resolution, principal.value, reason, access),
  );
}

// vault_ratify's body, run under the action's decision lock.
async function decideLocked(
  vaultRoot: string,
  actionId: string,
  decision: "approve" | "reject",
  resolution: "landed" | "not-landed" | undefined,
  principalName: string,
  reason: string | undefined,
  access?: AccessContext,
): Promise<Result<RatifyResult, Error>> {
  const id = { value: actionId };
  const principal = { value: principalName };

  // Validate the action exists and is still open.
  const found = await getStagedActionById(vaultRoot, id.value);
  if (!found.ok) return found;
  const action = found.value;
  if (!action) return err(new Error(`vault_ratify: unknown staged action: ${id.value}`));

  const attribution = {
    ratifiedAt: nowISO(),
    ratifiedBy: principal.value,
    ...(reason ? { reason } : {}),
    ...(access?.user != null ? { decidedByPrincipal: access.user } : {}),
  };

  // --- resolve an interrupted approval: record the human's finding, apply nothing ---
  if (resolution !== undefined) {
    if (action.status !== "applying") {
      return err(
        new Error(
          `vault_ratify: staged action ${id.value} is not interrupted (it is ` +
            `'${action.status}') — resolve_interrupted applies only to an 'applying' action`,
        ),
      );
    }
    let verifiedPaths: string[] = [];
    const finish = async (
      landedCommit: string | null,
      recovered?: LandedAssertion,
      paths: string[] = [],
    ): Promise<Result<RatifyResult>> => {
      verifiedPaths = paths;
      const tensions = recovered
        ? await recordPositionTensions(vaultRoot, action.targetPath, recovered)
        : {};
      const settled = await recordDecision(
        vaultRoot,
        id.value,
        { status: resolution === "landed" ? "ratified" : "pending", ...attribution },
        { expect: "applying" },
      );
      if (!settled.ok) return settled;
      return ok({
        action_id: id.value,
        decision: "resolve",
        applied: false,
        resolved_interrupted: resolution,
        ...tensions,
        ...(landedCommit ? { commit: landedCommit } : {}),
      });
    };
    if (resolution === "not-landed" && action.actionType !== "merge") return finish(null);
    const settled = await settleInterruptedWrite(
      vaultRoot,
      action,
      principal.value,
      resolution,
      finish,
      access,
    );
    if (settled.ok && action.actionType === "merge") {
      const refreshed = await refreshResolvedMerge(vaultRoot, verifiedPaths).catch(() => false);
      if (!refreshed)
        process.stderr.write("daftari: could not refresh resolved merge, run vault_reindex\n");
    }
    return settled;
  }

  if (action.status !== "pending") return err(notPendingError(action));

  // --- reject: record and apply nothing ---
  if (decision === "reject") {
    const recorded = await recordDecision(vaultRoot, id.value, {
      status: "rejected",
      ...attribution,
    });
    if (!recorded.ok) return recorded;
    return ok({ action_id: id.value, decision, applied: false });
  }

  // --- approve: dispatch by action type to the matching write tool ---
  // A refusal before the write leaves the action pending for retry. If the
  // file landed and Git failed, keep it applying for verified recovery.
  const diff =
    action.proposedDiff && typeof action.proposedDiff === "object"
      ? (action.proposedDiff as Record<string, unknown>)
      : {};

  // Tier 0 ratify gate (#232; quick win 1 of #236). Ratification is already a
  // gate, so blocking here does not violate the advisory-curation rule — the
  // direct write tools stay unblocked. A blocked approval is an error, which
  // leaves the action pending (same contract as a dispatch failure): fix the
  // underlying state and re-approve, or reject. Under RBAC the error names
  // only docs the ratifier can read; a hidden remainder is coarsened
  // (#217 B′), never reported as an exact count.
  // A `write` proposal's payload shape is needed by both the gate and the
  // dispatch — validate it once, up front. A malformed payload errors and
  // leaves the action pending, same contract as a malformed supersede diff.
  let writePayload: { frontmatter: Record<string, unknown>; body: string } | null = null;
  let assertion: LandedAssertion | undefined;
  if (action.actionType === "write") {
    if (diff.frontmatter === null || typeof diff.frontmatter !== "object") {
      return err(
        new Error(`vault_ratify: write action ${id.value} needs proposed_diff.frontmatter`),
      );
    }
    if (typeof diff.body !== "string") {
      return err(new Error(`vault_ratify: write action ${id.value} needs proposed_diff.body`));
    }
    writePayload = { frontmatter: diff.frontmatter as Record<string, unknown>, body: diff.body };
  }

  if (
    action.actionType === "promote" ||
    action.actionType === "deprecate" ||
    action.actionType === "write"
  ) {
    const loaded = await loadDocuments(vaultRoot);
    // Fail closed: without the doc set there is no gate, so no dispatch.
    if (!loaded.ok) return loaded;
    const visible = access
      ? (d: LoadedDoc) => canRead(access.role, d.frontmatter.collection)
      : undefined;

    if (action.actionType === "write" && writePayload) {
      // A write proposal whose POST-state is canonical is a promote in one
      // step — hold it to the same tier-0 bar. The post-state is NOT the
      // payload as submitted: vaultWrite's update path merges the payload
      // UNDER the existing frontmatter (#113 — omitted keys are inherited,
      // explicit nulls delete), so gate the same merge. Judging the payload
      // alone has two bypasses: omitted `sources` inherit the on-disk value
      // unseen, and an omitted `status` on an already-canonical doc keeps it
      // canonical while dodging a payload-declared-status check.
      const existing = loaded.value.find((d) => d.path === action.targetPath);
      const mergedRaw: Record<string, unknown> = existing
        ? { ...(existing.frontmatter as Record<string, unknown>) }
        : {};
      for (const [key, value] of Object.entries(writePayload.frontmatter)) {
        if (value === null) delete mergedRaw[key];
        else mergedRaw[key] = value;
      }
      // Validate with the vault's schema extensions, same as the dispatch —
      // without them a required extension field missing from a canonical
      // write proposal would slip past the tier-0 schema check and only fail
      // later with the generic invalid-frontmatter error.
      const gateConfig = loadConfig(vaultRoot);
      if (!gateConfig.ok) return gateConfig;
      const { frontmatter, report } = validateFrontmatter(
        mergedRaw,
        gateConfig.value.schemaExtensions,
      );
      // Only the trusted proposal envelope identifies an assertion. Reuse
      // the validated snapshot that the base_version check protects. Never
      // infer authorship from the rationale, the approver or a generic diff.
      if (action.assertedPositionId) {
        const positions = frontmatter.positions;
        const newPosition = positions?.find((p) => p.id === action.assertedPositionId);
        if (!action.baseVersion || !positions || !newPosition || newPosition.superseded_by) {
          return err(new Error(`vault_ratify: invalid staged assertion ${id.value}`));
        }
        assertion = { title: frontmatter.title, positions, newPosition };
      }
      if (frontmatter.status === "canonical") {
        // Splice the merged post-state in as a synthetic doc (replacing any
        // existing doc at the target) and reuse the promote gate wholesale.
        const synthetic: LoadedDoc = {
          path: action.targetPath,
          frontmatter,
          content: writePayload.body,
          validation: report,
        };
        const docs = [...loaded.value.filter((d) => d.path !== action.targetPath), synthetic];
        const problems = promoteGateProblems(tier0PromoteGate(docs, action.targetPath, visible));
        if (problems !== null) {
          return err(
            new Error(
              `vault_ratify: tier-0 gate blocked canonical write of ${action.targetPath}: ` +
                `${problems} — the action stays pending`,
            ),
          );
        }
      } else if (
        existing?.frontmatter.status === "canonical" &&
        !(typeof frontmatter.superseded_by === "string" && frontmatter.superseded_by.length > 0)
      ) {
        // The mirror case: a write whose merged post-state moves an
        // already-canonical doc AWAY from canonical is a deprecate in one
        // step — without a superseded_by forward it strands canonical
        // dependents exactly like an unforwarded staged deprecate, so it
        // gets the same gate. A merged superseded_by provides the
        // resolution path and passes, same as a forwarded deprecate.
        const problems = deprecateGateProblems(
          tier0DeprecateGate(loaded.value, action.targetPath, visible),
        );
        if (problems !== null) {
          return err(
            new Error(
              `vault_ratify: tier-0 gate blocked demoting write of ${action.targetPath} ` +
                `(canonical → ${frontmatter.status}): ${problems} — supersede ` +
                `with a successor or update the dependents first; the action stays pending`,
            ),
          );
        }
      }
    } else if (action.actionType === "promote") {
      const problems = promoteGateProblems(
        tier0PromoteGate(loaded.value, action.targetPath, visible),
      );
      if (problems !== null) {
        return err(
          new Error(
            `vault_ratify: tier-0 gate blocked promote of ${action.targetPath}: ` +
              `${problems} — the action stays pending`,
          ),
        );
      }
    } else if (typeof diff.superseded_by !== "string") {
      // A deprecate carrying a superseded_by hint forwards dependents to a
      // successor (same as supersede) — only an unforwarded deprecate can
      // strand canonical dependents on a retired source.
      const problems = deprecateGateProblems(
        tier0DeprecateGate(loaded.value, action.targetPath, visible),
      );
      if (problems !== null) {
        return err(
          new Error(
            `vault_ratify: tier-0 gate blocked deprecate of ${action.targetPath}: ` +
              `${problems} — supersede with a successor or update the ` +
              `dependents first; the action stays pending`,
          ),
        );
      }
    }
  }

  // Plan the dispatch first: every payload check that can fail without
  // touching the vault runs before the applying marker, so a malformed
  // proposal leaves no trace in the log.
  let marked = false;
  const mark = async (mergeVersions?: MergeVersion[]): Promise<Result<void>> => {
    const result = await recordDecision(vaultRoot, id.value, {
      status: "applying",
      ...attribution,
      mergeVersions,
    });
    if (!result.ok) return result;
    marked = true;
    return ok(undefined);
  };
  let run: () => Promise<Result<WriteResult, Error>>;
  switch (action.actionType as StagedActionType) {
    case "write": {
      // Payload validated above (writePayload is always set for this type).
      // The proposer's run_id (stamped at stage time) is carried into the
      // write so provenance correlates the landed content with the run that
      // proposed it (#235 → #233).
      if (!writePayload) {
        return err(new Error(`vault_ratify: write action ${id.value} lost its payload`));
      }
      run = () =>
        vaultWrite(
          vaultRoot,
          {
            path: action.targetPath,
            frontmatter: writePayload.frontmatter,
            body: writePayload.body,
            agent: principal.value,
            ...(action.runId ? { run_id: action.runId } : {}),
            // LD-13 ratify staleness guard: a 'write' proposal's frontmatter is a
            // (possibly full-field) snapshot computed against the document as it
            // stood when the proposal was staged. Passing that as base_version
            // makes vaultWrite's existing stale-write check (write.ts) reject a
            // replay against a document that changed since staging, instead of
            // silently overwriting the change. Absent on
            // proposals staged before this field existed — old records keep
            // today's behavior (no staleness check, last-write-wins).
            ...(action.baseVersion ? { base_version: action.baseVersion } : {}),
          },
          access,
        );
      break;
    }
    case "promote":
      run = () =>
        vaultPromote(vaultRoot, { path: action.targetPath, agent: principal.value }, access);
      break;
    case "deprecate": {
      const deprecateArgs: Record<string, unknown> = {
        path: action.targetPath,
        agent: principal.value,
        reason: action.rationale,
      };
      // Carry through a superseded_by hint from the proposed diff if present.
      if (typeof diff.superseded_by === "string") {
        deprecateArgs.superseded_by = diff.superseded_by;
      }
      run = () => vaultDeprecate(vaultRoot, deprecateArgs, access);
      break;
    }
    case "supersede": {
      // proposed_diff = { superseded_by: "<new_path>" }
      if (typeof diff.superseded_by !== "string" || diff.superseded_by.trim().length === 0) {
        return err(
          new Error(`vault_ratify: supersede action ${id.value} needs proposed_diff.superseded_by`),
        );
      }
      run = () =>
        vaultSupersede(
          vaultRoot,
          {
            old_path: action.targetPath,
            new_path: diff.superseded_by,
            reason: action.rationale,
            agent: principal.value,
          },
          access,
        );
      break;
    }
    case "unsupersede":
      // proposed_diff carries nothing: the rationale is the reversal's reason.
      run = () =>
        vaultUnsupersede(
          vaultRoot,
          { path: action.targetPath, reason: action.rationale, agent: principal.value },
          access,
        );
      break;
    case "confidence-up": {
      // proposed_diff = { confidence: "<low|medium|high>" }. The enum name is
      // confidence-up; the tool that applies it is vault_set_confidence.
      if (typeof diff.confidence !== "string") {
        return err(
          new Error(
            `vault_ratify: confidence-up action ${id.value} needs proposed_diff.confidence`,
          ),
        );
      }
      run = () =>
        vaultSetConfidence(
          vaultRoot,
          {
            path: action.targetPath,
            confidence: diff.confidence,
            reason: action.rationale,
            agent: principal.value,
          },
          access,
        );
      break;
    }
    case "merge": {
      // proposed_diff = { merge_from: [path_a, path_b], body, frontmatter? };
      // the staged target_path is the merge target.
      const mergeFrom = Array.isArray(diff.merge_from) ? diff.merge_from : null;
      if (
        mergeFrom?.length !== 2 ||
        typeof mergeFrom[0] !== "string" ||
        typeof mergeFrom[1] !== "string" ||
        typeof diff.body !== "string"
      ) {
        return err(
          new Error(
            `vault_ratify: merge action ${id.value} needs proposed_diff.merge_from ` +
              "(two paths) and proposed_diff.body",
          ),
        );
      }
      const mergeArgs: Record<string, unknown> = {
        path_a: mergeFrom[0],
        path_b: mergeFrom[1],
        target_path: action.targetPath,
        body: diff.body,
        agent: principal.value,
      };
      if (diff.frontmatter && typeof diff.frontmatter === "object") {
        mergeArgs.frontmatter = diff.frontmatter;
      }
      run = () => vaultMerge(vaultRoot, mergeArgs, access, mark);
      break;
    }
    case "repin": {
      // R5: recompute against the CURRENT working tree at dispatch time, not the
      // staged diff — the staged replacements are advisory display only. A fresh
      // zero-replacement result means either the pin was already fixed or the code
      // moved to an unresolvable state; in both cases the action stays pending.
      const repinPlan = await computeRepin(vaultRoot, action.targetPath);
      if (!repinPlan.ok) {
        return err(
          new Error(
            `vault_ratify: computeRepin failed for ${action.targetPath}: ` +
              `${repinPlan.error.message} — the action stays pending`,
          ),
        );
      }
      if (repinPlan.value.replacements.length === 0) {
        return err(
          new Error(
            `vault_ratify: nothing is currently relocated for ${action.targetPath} — ` +
              `the pin may have been fixed or the block deleted; the action stays pending`,
          ),
        );
      }

      // Re-read and re-parse the doc here even though computeRepin already parsed it
      // internally. This is intentional: the doc could be modified between computeRepin's
      // read and this dispatch (e.g. a concurrent write), so we need a fresh snapshot to
      // guarantee the body and non-describes frontmatter we forward to vaultWrite are
      // current. RepinPlan intentionally omits the parsed body to keep it minimal.
      const resolvedRepin = resolveVaultPath(vaultRoot, action.targetPath);
      if (!resolvedRepin.ok) {
        return err(
          new Error(
            `vault_ratify: cannot resolve path ${action.targetPath}: ` +
              `${resolvedRepin.error.message} — the action stays pending`,
          ),
        );
      }
      const currentFile = await readFile(resolvedRepin.value.absPath);
      if (!currentFile.ok) {
        return err(
          new Error(
            `vault_ratify: document not found at dispatch: ${action.targetPath} — ` +
              `the action stays pending`,
          ),
        );
      }
      const currentParsed = parseDocument(currentFile.value);
      if (!currentParsed.ok) {
        return err(
          new Error(
            `vault_ratify: cannot parse document ${action.targetPath}: ` +
              `${currentParsed.error.message} — the action stays pending`,
          ),
        );
      }

      // Build the new `describes` array: replace exact matches; leave everything else
      // byte-identical. Array order is preserved (R7: invariants — repin can NEVER
      // wholesale-replace describes; only matching entries are rewritten).
      const currentDescribes: string[] = currentParsed.value.frontmatter.describes ?? [];
      const replacementMap = new Map(
        repinPlan.value.replacements.map((r) => [r.old, r.new] as [string, string]),
      );
      const newDescribes = currentDescribes.map((entry) => replacementMap.get(entry) ?? entry);

      run = () =>
        vaultWrite(
          vaultRoot,
          {
            path: action.targetPath,
            frontmatter: { describes: newDescribes },
            body: currentParsed.value.content,
            agent: principal.value,
            ...(action.runId ? { run_id: action.runId } : {}),
          },
          access,
        );
      break;
    }
    default:
      return err(new Error(`vault_ratify: no dispatch for action type '${action.actionType}'`));
  }

  // Mark the approval in flight, then apply. If the process dies after the
  // write and before the terminal record, the action stays `applying` and is
  // never re-applied blindly (interruptedError).
  // Merges mark under the complete file lease set, after preflight.
  if (action.actionType !== "merge") {
    const result = await mark();
    if (!result.ok) return result;
  }
  const dispatched = await run();
  if (!dispatched.ok && isInterruptedMerge(dispatched.error)) {
    return err(
      new Error(`${dispatched.error.message} ${id.value} stays 'applying'. ${mergeRecoveryHelp}`),
    );
  }

  // A dispatch that did not apply returns the action to pending. If even that
  // record fails, the action stays `applying` — the safe side: it is surfaced
  // for a human instead of being re-applied.
  const release = async (why: string): Promise<Error | null> => {
    if (!marked) return null;
    const reopened = await recordDecision(
      vaultRoot,
      id.value,
      { status: "pending", ...attribution, reason: why },
      { expect: "applying" },
    );
    return reopened.ok ? null : reopened.error;
  };

  if (!dispatched.ok && !isLandedCommitFailure(dispatched.error)) {
    const releaseError = await release(`approval did not apply: ${dispatched.error.message}`);
    if (releaseError) {
      return err(
        new Error(
          `${dispatched.error.message} — and the action could not be returned to pending ` +
            `(${releaseError.message}); it stays 'applying' until resolved with resolve_interrupted`,
        ),
      );
    }
    // LD-13: a base_version mismatch means the document changed since this
    // proposal was staged — the underlying rejection (write.ts) is correct
    // but generic ("stale write: <path> changed since base_version"). Name
    // the proposal and spell out the resolution here: a ratified diff is
    // never recomputed automatically (it may no longer be a safe/valid
    // mutation of the current document), so the fix is reject-and-re-propose,
    // not retry. The action stays pending either way (no decision recorded).
    if (isStaleWriteError(dispatched.error)) {
      return err(
        new Error(
          `vault_ratify: staged action ${id.value} is stale — ${action.targetPath} changed ` +
            `since this proposal was staged, so ratifying it now would silently discard that ` +
            `change. The action stays pending: reject ${id.value} and ask the proposer to ` +
            `re-propose against the current document (a ratified diff is never auto-recomputed). ` +
            `(${dispatched.error.message})`,
        ),
      );
    }
    return dispatched;
  }

  // Shadow mode (§11.5): the dispatch computed and shadow-logged the write but
  // applied nothing. Recording a `ratified` decision over a write that never
  // landed would be false history — leave the action pending so a live-mode
  // ratification can really apply it later.
  if (dispatched.ok && dispatched.value.shadow) {
    const releaseError = await release("shadow mode: computed, not applied");
    if (releaseError) return err(releaseError);
    return ok({ action_id: id.value, decision, applied: false, shadow: true });
  }

  const tensions = assertion
    ? await recordPositionTensions(vaultRoot, action.targetPath, assertion)
    : undefined;
  if (!dispatched.ok) {
    return err(
      new Error(
        `${dispatched.error.message}` +
          (tensions?.tension_error ? `. Tension log failed: ${tensions.tension_error}` : "") +
          `. ${id.value} stays 'applying' — resolve it with resolve_interrupted: "landed"`,
      ),
    );
  }

  const recorded = await recordDecision(
    vaultRoot,
    id.value,
    { status: "ratified", ...attribution },
    { expect: "applying" },
  );
  if (!recorded.ok) {
    // The write landed but its decision did not: the action stays `applying`,
    // which is exactly what a later decision needs to see.
    return err(
      new Error(
        `vault_ratify: ${action.actionType} of ${action.targetPath} was applied` +
          (dispatched.value.commit ? ` (commit ${dispatched.value.commit})` : "") +
          ` but the decision could not be recorded (${recorded.error.message}); ` +
          `${id.value} stays 'applying' — resolve it with resolve_interrupted: "landed"`,
      ),
    );
  }

  return ok({
    action_id: id.value,
    decision,
    applied: true,
    ...tensions,
    ...(dispatched.value.commit ? { commit: dispatched.value.commit } : {}),
  });
}

// ---------------------------------------------------------------------------
// Output schemas (spec 2026-07-26, Decision 3)
// ---------------------------------------------------------------------------

const stageActionOutputSchema: Record<string, unknown> = {
  type: "object",
  properties: {
    id: { type: "string", description: "Id of the staged proposal, e.g. 'stage-042'" },
    expires_at: { type: "string", description: "ISO 8601 instant the proposal auto-expires" },
    // #235: empty when the proposal is uncontested.
    conflicts_with: {
      type: "array",
      items: { type: "string" },
      description: "Ids of other pending proposals already targeting the same document",
    },
    tension_id: {
      type: ["string", "null"],
      description: "Id of the inter-proposal tension logged for the conflict, null when none",
    },
    // Present only when the proposal staged but the tension write failed —
    // the conflict is still in conflicts_with; this names why the log entry
    // is missing.
    tension_error: { type: "string" },
  },
  required: ["id", "expires_at", "conflicts_with", "tension_id"],
  additionalProperties: false,
};

const ratifyOutputSchema: Record<string, unknown> = {
  type: "object",
  properties: {
    action_id: { type: "string" },
    decision: { type: "string", enum: ["approve", "reject", "resolve"] },
    applied: {
      type: "boolean",
      description: "True only when the dispatch actually wrote; false on reject and in shadow mode",
    },
    commit: { type: "string", description: "Git commit the applied write landed in" },
    tension_ids: {
      type: "array",
      items: { type: "string" },
      description: "New positional disagreements recorded for an approved assertion",
    },
    tension_error: {
      type: "string",
      description:
        "Assertion applied but tension logging failed. Inspect position integrity before relying on warnings.",
    },
    // §11.5: computed and shadow-logged but not written — the action stays
    // pending for a live ratification later.
    shadow: { type: "boolean" },
    // 8i1l: present when the call settled an interrupted approval.
    resolved_interrupted: { type: "string", enum: ["landed", "not-landed"] },
  },
  required: ["action_id", "decision", "applied"],
  additionalProperties: false,
};

// ---------------------------------------------------------------------------
// MCP tool definitions
// ---------------------------------------------------------------------------

export const stagedActionTools: ToolDefinition[] = [
  {
    name: "vault_stage_action",
    title: "Stage an action for ratification",
    annotations: { destructiveHint: false },
    description:
      "Record a proposed change to the vault for later human ratification via " +
      "vault_ratify. The action waits in a pending queue and auto-expires after " +
      "ttl_days (default 14). This is the producer side of the staged-action " +
      "queue — normally called by the curation loop or an agent, not by a human " +
      "directly. Action types: promote, deprecate, supersede, unsupersede, merge, " +
      "confidence-up, write, repin. proposed_diff carries the per-action payload " +
      "replayed on ratification: supersede → {superseded_by}, unsupersede → {} " +
      "(the rationale becomes the reversal's reason; the document returns to " +
      "draft), confidence-up → {confidence}, merge → " +
      "{merge_from: [path_a, path_b], body, frontmatter?}, " +
      "write → {frontmatter, body} (full content; the target may be a new " +
      "document), repin → {} or {replacements: [{old, new}]} (advisory; " +
      "stage time runs computeRepin and stamps in the computed old→new pairs; " +
      "the dispatch recomputes authoritatively at ratify time — fail-fast if no " +
      "pin on the target is currently relocated). If other pending proposals " +
      "already target the same document, the new one still lands — both stay " +
      "pending — and an inter-proposal tension is logged; the result carries " +
      "conflicts_with and tension_id.",
    inputSchema: {
      type: "object",
      properties: {
        action_type: {
          type: "string",
          enum: [...STAGED_ACTION_TYPES],
          description: "The kind of change being proposed",
        },
        target_path: {
          type: "string",
          description: "Vault-relative path of the document the action targets",
        },
        proposed_by: {
          type: "string",
          description: "Principal proposing the action, e.g. 'agent:curation-loop'",
        },
        rationale: {
          type: "string",
          description: "One-sentence explanation of why this action is proposed",
        },
        proposed_diff: {
          type: "object",
          description:
            "The proposed frontmatter delta or write payload, shape depending " +
            "on action_type. Stored verbatim and replayed on ratification.",
          additionalProperties: true,
        },
        ttl_days: {
          type: "number",
          description: "Days until the action auto-expires if not ratified (default 14)",
        },
        run_id: {
          type: "string",
          description:
            "Optional trace/run identifier of the proposing run. Recorded on " +
            "the proposal and carried into provenance when a write action is " +
            "ratified.",
        },
      },
      required: ["action_type", "target_path", "proposed_by", "rationale", "proposed_diff"],
      additionalProperties: false,
    },
    outputSchema: stageActionOutputSchema,
    handler: (vaultRoot, args, access) => vaultStageAction(vaultRoot, args, access),
  },
  {
    name: "vault_ratify",
    title: "Approve or reject a staged action",
    annotations: { destructiveHint: true },
    description:
      "Approve or reject a single pending staged action. On approve, dispatches " +
      "to the matching write tool (promote → vault_promote, deprecate → " +
      "vault_deprecate, supersede → vault_supersede, unsupersede → " +
      "vault_unsupersede, confidence-up → vault_set_confidence, merge → vault_merge, write → vault_write, " +
      "repin → recomputes pins fresh and lands via vault_write) and " +
      "auto-commits. On reject, " +
      "records the rejection and applies nothing. A refusal before writing leaves the " +
      "action pending. A partial merge or Git failure after writing leaves it 'applying' for recovery. " +
      "Approving a promote, an unforwarded deprecate, or a " +
      "write that declares status canonical runs the " +
      "tier-0 gate first (#232): if applying would create a certain structural " +
      "violation (broken source refs, canonical citing draft/deprecated/archived, " +
      "schema-invalid frontmatter, stranded canonical dependents), the approval " +
      "errors and the action stays pending — fix the state and re-approve, or " +
      "reject. Errors if the id is unknown or the action is not pending " +
      "(already decided or expired). Requires the role's 'ratify' grant. If " +
      "the vault runs shadow_mode, an approved dispatch is computed and " +
      "shadow-logged but NOT applied — the result carries shadow: true and " +
      "the action stays pending for a live ratification later. Decisions on one " +
      "action are exclusive: a concurrent second decision errors instead of " +
      "racing. An approval interrupted after its write but before its decision " +
      "is left 'applying' and refused until settled with resolve_interrupted.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Id of the staged action to decide, e.g. 'stage-042'",
        },
        decision: {
          type: "string",
          enum: ["approve", "reject"],
          description:
            "Whether to approve (apply) or reject the action. Omit it to have " +
            "the server elicit the decision from the human as a form " +
            "(spec 2026-07-26, Decision 5): the server proposes, the human " +
            "disposes, and the form's preselected answer is the safe 'reject'.",
        },
        principal: {
          type: "string",
          description: "Who is deciding, e.g. 'human:mihir'. Recorded and used as the write agent.",
        },
        reason: {
          type: "string",
          description: "Optional free-text reason recorded with the decision",
        },
        resolve_interrupted: {
          type: "string",
          enum: ["landed", "not-landed"],
          description:
            "Settle an approval that was interrupted between its write and its " +
            "decision (status 'applying'), instead of passing a decision. Inspect " +
            "the target and any merge sources first. 'landed' checks the target, " +
            "proposed body and merge links, commits outstanding changes when auto_commit " +
            "is on and records ratification. For merges, 'landed' verifies the completed " +
            "files and 'not-landed' requires restoration of all originals before reopening. " +
            "Neither re-applies the action.",
        },
      },
      required: ["id", "principal"],
      additionalProperties: false,
    },
    outputSchema: ratifyOutputSchema,
    handler: (vaultRoot, args, access) => vaultRatify(vaultRoot, args, access),
  },
];
