// Write-path tools: vault_write, vault_patch, vault_append, vault_promote,
// vault_deprecate, vault_unsupersede.
//
// Every write follows the same shape: validate inputs, acquire a file-level
// lock, mutate the markdown file on disk, refresh the search index, auto-commit
// to git, append a provenance line, then release the lock. The lock is always
// released — even on failure — and handlers return Result, never throw.
//
// Git is the version-control layer: the auto-commit *is* the document history.
// The provenance log is a separate advisory audit trail.

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import matter from "gray-matter";
import { acquireLock, mintLeaseHolder, openLockDb, releaseLock } from "../access/locks.js";
import {
  type AccessContext,
  canPromote,
  canRead,
  canWrite,
  isProposeOnly,
} from "../access/rbac.js";
import { mintConsumesEdges } from "../curation/consumes.js";
import {
  leakLedgerPath,
  privateReadsForRun,
  privateReadsForRunStrict,
} from "../curation/leak-ledger.js";
import { foreignPositionViolation } from "../curation/positions.js";
import { frontmatterDiff, recordProvenance } from "../curation/provenance.js";
import {
  appendReviewEvents,
  docReviewItem,
  principalKindForVault,
} from "../curation/review-log.js";
import { recordShadowAction } from "../curation/shadow.js";
import { resolveVaultSourceRef } from "../curation/source-refs.js";
import { type MergeVersion, stageActionWithConflictCheck } from "../curation/staged-actions.js";
import { closesSupersedeLoop, type SupersedeEdit } from "../curation/supersede-chains.js";
import { sourceReadable, sourceVerifiable } from "../curation/tension-access.js";
import {
  type BlastDownstreamEntry,
  buildReverseLinkMap,
  buildReverseSourceMap,
  computeBlastForReader,
  type HiddenDownstream,
} from "../curation/tension-blast.js";
import {
  buildPathIndexes,
  extractLinks,
  loadDocuments,
  outgoingLinkTargets,
} from "../curation/vault-docs.js";
import {
  encodeLineageEntry,
  readersFromLineage,
  unionLineage,
} from "../distill/reader-fingerprint.js";
import { type ParsedDocument, parseDocument } from "../frontmatter/parser.js";
import { validateFrontmatter } from "../frontmatter/schema.js";
import { parseSourceRef } from "../frontmatter/source-ref.js";
import {
  CONFIDENCES,
  DOMAINS,
  type ExtensionValue,
  err,
  type Frontmatter,
  ok,
  type Position,
  PROVENANCES,
  type Result,
  STATUSES,
  TIERS,
  type Tier,
  type ValidationIssue,
  type ValidationReport,
} from "../frontmatter/types.js";
import { loadHooks, loadPreWriteTransformHooks } from "../hooks/loader.js";
import { runPreWriteHooks, runPreWriteTransformHooks } from "../hooks/runner.js";
import type { HookOperation } from "../hooks/types.js";
import { getIndexStatus, indexingBusyMessage } from "../search/index-state.js";
import { indexDocument } from "../search/reindex.js";
import { noteSelfWrite } from "../search/self-write.js";
import { allDocumentPaths, getDocumentsByPaths } from "../storage/index-db.js";
import {
  collectionOfPath,
  matchesIgnoreList,
  readFile,
  readFileIfPresent,
  resolveVaultPath,
} from "../storage/local.js";
import {
  type DaftariConfig,
  type LeakGateConfig,
  loadConfig,
  type SchemaExtension,
  type VaultVisibility,
} from "../utils/config.js";
import { normalizeIsoDate } from "../utils/dates.js";
import { commit } from "../utils/git.js";
import { sha256Hex } from "../utils/hash.js";
import { canonicalRel } from "../utils/paths.js";
import { readRunId } from "../utils/run-id.js";
import type { MintedEntry, UnresolvedEntry } from "./pin-mint.js";
import { mintDescribesPins } from "./pin-mint.js";
import type { ToolDefinition } from "./read.js";
import { openIndexForAccessOrNull } from "./search.js";

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

function todayISO(): string {
  return new Date().toISOString().slice(0, 10);
}

// --- supersession boundary (valid time) ------------------------------------
//
// `predecessor_valid_until` is the date the successor takes over. Supplying it
// lets one call record both the supersession event and the valid-time handoff,
// since the event IS the window boundary — derived from an authored relation
// plus a caller-supplied date, never inferred from statistics.
//
// Because the window is half-open, the supplied date is written VERBATIM: the
// predecessor's window ends exactly where the successor's begins, sharing no
// day and needing no arithmetic. That is what half-open buys, and it is worth
// the slightly less natural authoring precisely here — this is the path an
// agent drives, and an off-by-one would silently open a one-day hole in, or
// double-claim a day of, the vault's account of when a fact held.
//
// It only ever writes the PREDECESSOR. vault_supersede gates RBAC on the
// predecessor's collection alone, so touching the successor would be a write
// the caller may not be authorized for, on top of a second lock, a second
// provenance entry, and a multi-file commit. The successor's valid_from is
// surfaced as a hint for a separate, deliberate call.

// Reads and validates the optional `predecessor_valid_until` argument.
// Null when absent.
function readBoundary(args: Record<string, unknown>, tool: string): Result<string | null, Error> {
  const raw = args.predecessor_valid_until;
  if (raw === undefined || raw === null) return ok(null);
  if (typeof raw !== "string") {
    return err(new Error(`${tool}: 'predecessor_valid_until' must be a YYYY-MM-DD date string`));
  }
  const normalized = normalizeIsoDate(raw);
  if (normalized === null) {
    return err(
      new Error(`${tool}: 'predecessor_valid_until' must be a YYYY-MM-DD date, got "${raw}"`),
    );
  }
  return ok(normalized);
}

// Validates the predecessor's new valid_until, or refuses. An existing
// non-null valid_until that disagrees is an authored claim, and a convenience
// argument does not get to overwrite one — the caller reconciles the two dates
// themselves. An agreeing value passes through idempotently.
function closingUntil(
  fm: Frontmatter,
  boundary: string,
  tool: string,
  path: string,
): Result<string, Error> {
  const existing = fm.valid_until ?? null;
  if (existing !== null && existing !== boundary) {
    return err(
      new Error(
        `${tool}: ${path} already declares valid_until ${existing}, but ` +
          `predecessor_valid_until ${boundary} was supplied. Refusing to overwrite an ` +
          "authored value — reconcile the two dates, or omit the argument and set " +
          "valid_until directly.",
      ),
    );
  }
  return ok(boundary);
}

// The successor-side follow-up the caller should make deliberately, through
// the tool that carries the successor's own RBAC gate. Under a half-open
// window the successor's valid_from is the SAME date — that is the point.
function boundaryHint(successorPath: string, boundary: string): string {
  return (
    `valid_until was set on the predecessor. The successor ${successorPath} was NOT ` +
    `modified — set 'valid_from: ${boundary}' on it with vault_write if that is the ` +
    "date its claim starts holding (the two windows meet exactly, sharing no day)."
  );
}

// Refuses writes while the index is being (re)built. The write path ends in
// indexDocument(), which races with a concurrent reindexVault() — the reindex
// clears the index and re-inserts every document, so a write that lands in
// between can be wiped or land against a half-built index. Failing fast keeps
// hooks, locks, and git commits from running for a write we can't index yet.
export function requireIndexReady(): Result<void, Error> {
  const status = getIndexStatus();
  if (status.status === "indexing") {
    return err(new Error(indexingBusyMessage(status)));
  }
  if (status.status === "error") {
    return err(new Error(`vault index is in error state: ${status.error ?? "unknown"}`));
  }
  return ok(undefined);
}

// A document's RBAC collection: its frontmatter `collection`, falling back to
// the top-level directory of its vault-relative path.
function collectionOf(relPath: string, fm: Frontmatter): string {
  return fm.collection || collectionOfPath(relPath);
}

// An ignored path is not a vault document (#646). A write there would commit a
// file that no search, status or lint can see, so it is refused instead.
export function refuseIgnoredPath(relPath: string, ignore: readonly string[]): Result<void, Error> {
  if (!matchesIgnoreList(relPath, ignore)) return ok(undefined);
  return err(new Error(`${relPath} is excluded by the vault's 'ignore' config`));
}

// The collection the write gate for a *new* write must key off: the top-level
// directory the bytes physically land in, i.e. the resolved target path's first
// path segment — NEVER the caller-declared frontmatter.collection. Honoring the
// declared string let a role with write on collection A drop a file into
// collection B by lying in the frontmatter (S1, 2026-07-01 review): the gate
// checked A while `resolveVaultPath` wrote into B.
//
// `relPath` is lexically canonicalized against the vault root so an aliased path
// (`competitive-intel/../pricing/x.md`) resolves to its true top-level dir
// before the gate. This is pure path math — no disk I/O — so the check still
// runs before we touch the target, preserving "deny before revealing anything".
// A path that escapes the root yields a `..`-leading segment, which no role can
// write; `resolveVaultPath` rejects it properly downstream.
export function targetCollection(vaultRoot: string, relPath: string): string {
  const rel = relative(resolve(vaultRoot), resolve(vaultRoot, relPath));
  return collectionOfPath(rel.split(sep).join("/"));
}

// Resolves an extension field's serializable value from the raw frontmatter:
// the value as written, with a js-yaml Date normalized to a YYYY-MM-DD string.
// A missing field — `undefined` or `null`, the latter matching how the
// validator reads it — yields undefined so the caller can omit the key.
// Defaults are not applied here; see applyExtensionDefaults.
function extensionValue(
  raw: Record<string, unknown>,
  ext: SchemaExtension,
): ExtensionValue | undefined {
  const v = raw[ext.field];
  if (v === undefined || v === null) return undefined;
  if (ext.type === "date" && v instanceof Date && !Number.isNaN(v.getTime())) {
    return v.toISOString().slice(0, 10);
  }
  return v as ExtensionValue;
}

// Fills missing extension fields from their declared defaults, returning a new
// record. Used only on the vault_write path — a full-frontmatter write. The
// append / promote / deprecate tools mutate an existing document and must not
// inject new fields, so they serialize the document's raw frontmatter as-is.
export function applyExtensionDefaults(
  raw: Record<string, unknown>,
  extensions: SchemaExtension[],
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw };
  for (const ext of extensions) {
    const v = out[ext.field];
    if ((v === undefined || v === null) && ext.default !== undefined) {
      out[ext.field] = ext.default;
    }
  }
  return out;
}

// Serializes a frontmatter block and markdown body back into file text.
// Built-in fields are written first in schema order, then config-declared
// extension fields in declaration order, so a round-tripped document has
// stable, predictable frontmatter regardless of the input object's key order.
export function serializeDocument(
  fm: Frontmatter,
  body: string,
  extensions: SchemaExtension[] = [],
  raw: Record<string, unknown> = {},
): string {
  const ordered: Record<string, unknown> = {
    title: fm.title,
    domain: fm.domain,
    collection: fm.collection,
    status: fm.status,
    confidence: fm.confidence,
    created: fm.created,
    updated: fm.updated,
    updated_by: fm.updated_by,
    provenance: fm.provenance,
    // `?? null` — a hand-built Frontmatter that predates tier may carry
    // undefined here, which js-yaml refuses to dump (null it serializes fine,
    // matching the superseded_by convention).
    tier: fm.tier ?? null,
    criticality: fm.criticality ?? null,
    sources: fm.sources,
    superseded_by: fm.superseded_by,
    ttl_days: fm.ttl_days,
    // Emitted only when set (the positions convention) so documents outside a
    // series stay byte-stable.
    ...(fm.series != null ? { series: fm.series } : {}),
    // `?? null` for the same reason as tier: a hand-built Frontmatter that
    // predates these fields carries undefined, which js-yaml refuses to dump.
    valid_from: fm.valid_from ?? null,
    valid_until: fm.valid_until ?? null,
    // Emitted only when set (the positions convention) so documents without a
    // source time stay byte-stable.
    ...(fm.said_at != null ? { said_at: fm.said_at } : {}),
    tags: fm.tags,
    describes: fm.describes,
    // Emitted only when non-empty (the said_at convention), so documents that
    // amend nothing stay byte-stable.
    ...(fm.amends != null && fm.amends.length > 0 ? { amends: fm.amends } : {}),
    questions_answered: fm.questions_answered,
    questions_raised: fm.questions_raised,
    subjects: fm.subjects,
    // Positions (Slice 1): emitted ONLY when non-null — a deliberate exception
    // to the always-emit built-in convention so the thousands of legacy docs
    // stay byte-stable. A null typed value with surviving raw content (e.g. a
    // malformed hand-written positions block) still round-trips verbatim via
    // the raw-preservation loop below (#113).
    ...(fm.positions != null ? { positions: fm.positions } : {}),
    ...(fm.org_position != null ? { org_position: fm.org_position } : {}),
    ...(fm.contested != null ? { contested: fm.contested } : {}),
  };
  const handled = new Set<string>(Object.keys(ordered));
  for (const ext of extensions) {
    handled.add(ext.field);
    const value = extensionValue(raw, ext);
    if (value !== undefined) ordered[ext.field] = value;
  }
  // Preserve any remaining frontmatter the document already carries — fields
  // that are neither built-in nor a declared extension. They are written last,
  // in their raw insertion order, untyped. This keeps every serialize path
  // non-destructive: a tool-mediated write never silently drops a field the
  // author put there (#113). A null value is treated as absent (the same
  // convention declared extensions follow) and the key is omitted.
  for (const [key, value] of Object.entries(raw)) {
    if (handled.has(key)) continue;
    if (value === undefined || value === null) continue;
    // A js-yaml-parsed unquoted date arrives as a Date; serialize it date-only
    // (Daftari's YYYY-MM-DD convention) rather than letting js-yaml emit a full
    // ISO datetime — otherwise a custom field like `published: 2026-06-15` is
    // silently rewritten to `2026-06-15T00:00:00.000Z`. Mirrors extensionValue's
    // Date handling for declared fields.
    ordered[key] =
      value instanceof Date && !Number.isNaN(value.getTime())
        ? value.toISOString().slice(0, 10)
        : value;
  }
  return matter.stringify(body.startsWith("\n") ? body : `\n${body}`, ordered);
}

export interface WriteResult {
  path: string;
  action:
    | "create"
    | "update"
    | "patch"
    | "append"
    | "promote"
    | "deprecate"
    | "supersede"
    | "unsupersede"
    | "merge"
    | "confidence-set"
    | "tier-set"
    | "assert"
    | "consolidate"
    | "staged";
  // Short commit hash when the write was auto-committed; null when the vault
  // is configured with `auto_commit: false` and the caller owns git.
  commit: string | null;
  committed: boolean;
  status: string;
  updated: string;
  validation: ValidationReport;
  indexUpdated: boolean;
  // Set when a `predecessor_valid_until` write closed a predecessor's window:
  // names the successor and the valid_from the caller probably wants on it,
  // which under a half-open window is the same date. A hint, not an action —
  // the successor is deliberately never written here.
  hint?: string;
  // True when the vault runs shadow_mode (spec §11.5): the write was computed
  // and logged to .daftari/shadow-actions.jsonl but NOTHING was written —
  // no file, no commit, no index update, no provenance entry.
  shadow?: boolean;
  // Advisory nudge (#169), vault_write overwrites only: replacing a document
  // in place destroys the prior version's lineage; when the write records a
  // changed fact, vault_supersede preserves the old doc and mints the
  // superseded_by edge instead. Purely additive — the write has already
  // landed, nothing blocks, no edge is auto-created.
  supersede_hint?: string;
  // vault_supersede only (#639): the named successor is itself retired, so the
  // chain does not end there. The write landed; a loop-closing one is refused.
  successor_warning?: string;
  // #4: advisory epistemic-boundary warnings — this accumulation-domain
  // write references generative-domain docs (via `sources` or body links).
  // Speculative sketches must not read as settled canon. The write has
  // landed; nothing blocks, nothing is auto-fixed. The typed-channel half
  // (`sources`) is also a tier-0 lint finding (domainLeaks).
  domain_warnings?: string[];
  // #643: `amends` targets that will surface on nothing. The relation lands on
  // this document, so the writer cannot see a typo from the earlier one. A
  // hidden target reads exactly like an absent one (no existence oracle). The
  // write has landed; nothing blocks.
  amends_warnings?: string[];
  // Set when a propose-only role's vault_write was coerced into a staged
  // `write` proposal (#235): the staged action's id/expiry, plus any pending
  // proposals already contesting the same target and the inter-proposal
  // tension logged for them. action is "staged" and nothing was written.
  // tension_error is present when the conflict tension could not be written
  // (the proposal still staged; conflicts_with still names the contenders).
  staged_id?: string;
  expires_at?: string;
  conflicts_with?: string[];
  tension_id?: string | null;
  tension_error?: string;
  // JIT anchor-pin minting outcome (U2, citation-anchors spec). Present ONLY
  // when at least one describes entry was mintable (had a shaless #L tail) —
  // null-when-silent, matching supersede_hint/domain_warnings precedent.
  // Absent on propose-only staged writes (nothing was written).
  pin_mint?: {
    minted: MintedEntry[];
    unresolved: UnresolvedEntry[];
  };
  // Downstream dependents advisory — set on vault_deprecate and
  // vault_supersede to surface which docs transitively depend on the
  // retracted doc (the full blast closure, matching vault_tension_blast).
  // Advisory only; no dependent is ever edited. Omitted on load failure.
  // (max_depth from the blast is intentionally not surfaced in this shape.)
  dependents?: {
    downstream: BlastDownstreamEntry[];
    primary_blast: number;
    advisory_blast: number;
    hidden_downstream: HiddenDownstream;
  };
  // Cross-vault leak gate (U3), `leak_gate.mode: "warn"` only: this run read
  // one or more private-visibility sources before writing into a shared
  // vault. The write landed anyway — `mode: "refuse"` is what blocks it.
  // Count only, never a path: same non-disclosure rule as the refusal.
  leak_warning?: string;
}

// First 12 chars of a 64-char SHA-256, for human-readable provenance reasons.
// Anything that is not a full SHA-256 is returned unchanged.
function shortHash(h: string): string {
  return h.length === 64 ? h.slice(0, 12) : h;
}

// Refuses a write whose base_version no longer matches the document: logs the
// "rejected_stale" provenance entry and returns the error isStaleWriteError
// classifies. The one place both shapes are defined, so the check inside
// performWrite's lock and vault_patch's pre-edit check cannot drift apart.
async function rejectStale(params: {
  vaultRoot: string;
  relPath: string;
  tool: string;
  agent: string;
  baseVersion: string;
  currentHash: string | null;
  principal?: string;
  runId?: string;
}): Promise<Result<never, Error>> {
  await recordProvenance(params.vaultRoot, {
    tool: params.tool,
    file: params.relPath,
    agent: params.agent,
    ...(params.principal ? { principal: params.principal } : {}),
    ...(params.runId ? { run_id: params.runId } : {}),
    action: "rejected_stale",
    reason:
      `stale: base_version ${shortHash(params.baseVersion)} != ` +
      `current ${params.currentHash ? shortHash(params.currentHash) : "<absent>"}`,
  });
  return err(new Error(`${STALE_WRITE_PREFIX} ${params.relPath} changed since base_version`));
}

// Runs the durable part of a write under an exclusive file lock: write the
// file, refresh the index, commit, log provenance. The lock is released in a
// finally block so a failure mid-write never wedges the file.
//
// Commit failure is fatal (the write is not durably recorded). Index and
// provenance failures are not — the index is a rebuildable cache and the log
// is advisory — so they are reported via `indexUpdated` rather than aborting.
//
// When `autoCommit` is false the commit step is skipped entirely: the file is
// still written, indexed, and provenance-logged, but `commit` is null and
// `committed` is false. The caller owns staging and committing.
//
// Optimistic concurrency: when `baseVersion` is supplied, the file on disk is
// hashed inside the lock and compared before any write. A mismatch (including
// a file that no longer exists, or never did) rejects the write as stale —
// nothing is written, committed, or indexed, and a "rejected_stale" provenance
// entry is logged. When `baseVersion` is omitted the check is skipped entirely
// and last-write-wins behavior is preserved.
async function performWrite(params: {
  vaultRoot: string;
  relPath: string;
  absPath: string;
  agent: string;
  tool: string;
  action: WriteResult["action"];
  fileText: string;
  newFrontmatter: Frontmatter;
  oldFrontmatter: Frontmatter | null;
  validation: ValidationReport;
  commitMessage: string;
  autoCommit: boolean;
  gitDir?: string;
  baseVersion?: string;
  shadowMode?: boolean;
  // The authenticated identity the server runs as (access.user), when an
  // AccessContext is present (§11.6). Recorded on provenance and shadow
  // entries as ground truth alongside the caller-claimed `agent`.
  principal?: string;
  // Caller-supplied trace/run identifier (#235), recorded on provenance
  // entries so one run's writes correlate (the #233 producer keys on this).
  runId?: string;
  // Whether this write changed the markdown body (#232 Tier 1). Each caller
  // knows its own semantics: content writes compute it, frontmatter-only
  // lifecycle tools pass false.
  bodyChanged?: boolean;
  // Caller-supplied rationale, recorded on the provenance entry (#640).
  reason?: string;
  // Cross-vault leak gate (U3): the WRITE TARGET vault's own visibility and
  // leak_gate config, as loaded by the caller (mirrors how shadowMode/
  // autoCommit/gitDir are threaded from the caller's config, not re-loaded
  // here). Every performWrite call site supplies these.
  visibility: VaultVisibility;
  leakGate: LeakGateConfig;
  // Whether the caller carries an AccessContext (an authenticated agent) as
  // opposed to an operator server (no --role, no access). Operators bypass
  // the leak gate's run_id-less refusal, mirroring the existing operator
  // bypass on the foreign-position check above (~line 1346).
  hasAccessContext: boolean;
}): Promise<Result<WriteResult, Error>> {
  // Loaded here, not threaded from callers like the fields above: this gate has
  // to hold for every write tool, including ones added later.
  const config = loadConfig(params.vaultRoot);
  if (!config.ok) return config;
  const ignored = refuseIgnoredPath(params.relPath, config.value.ignore);
  if (!ignored.ok) return ignored;

  // Shadow mode (spec §11.5): everything up to here ran exactly as live —
  // validation, RBAC, frontmatter assembly, diff — so the logged do() is one
  // that WOULD have executed. Log it with its impact/budget verdict and stop:
  // no lock, no file, no commit, no index, no provenance. base_version is
  // intentionally not checked — stale-write rejection guards a mutation, and
  // there is none.
  if (params.shadowMode) {
    const recorded = await recordShadowAction(params.vaultRoot, {
      tool: params.tool,
      action: params.action,
      targetPath: params.relPath,
      agent: params.agent,
      ...(params.principal ? { principal: params.principal } : {}),
      frontmatterDiff: frontmatterDiff(params.oldFrontmatter, params.newFrontmatter),
      commitMessage: params.commitMessage,
    });
    if (!recorded.ok) return recorded;
    return ok({
      path: params.relPath,
      action: params.action,
      commit: null,
      committed: false,
      status: params.newFrontmatter.status,
      updated: params.newFrontmatter.updated,
      validation: params.validation,
      indexUpdated: false,
      shadow: true,
    });
  }

  const lockDbResult = openLockDb(params.vaultRoot);
  if (!lockDbResult.ok) return lockDbResult;
  const lockDb = lockDbResult.value;
  // Minted ONCE per mutation attempt (S3-a) and reused at every acquire/
  // release below — never re-mint at the release site, or the release
  // silently no-ops and the path wedges for the 60s TTL.
  const holder = mintLeaseHolder(params.agent);

  try {
    const lock = acquireLock(lockDb, params.relPath, holder);
    if (!lock.ok) return lock;

    try {
      // Stale-write check, atomic with respect to other lock-holders. An
      // empty-string baseVersion is falsy here, so it is treated as "omitted".
      if (params.baseVersion) {
        const onDisk = await readFile(params.absPath);
        const currentHash = onDisk.ok ? sha256Hex(onDisk.value) : null;
        if (currentHash !== params.baseVersion) {
          return await rejectStale({
            vaultRoot: params.vaultRoot,
            relPath: params.relPath,
            tool: params.tool,
            agent: params.agent,
            baseVersion: params.baseVersion,
            currentHash,
            ...(params.principal ? { principal: params.principal } : {}),
            ...(params.runId ? { runId: params.runId } : {}),
          });
        }
      }

      // Cross-vault leak gate (U3): the write-time refusal. Runs AFTER the
      // stale-write check (a stale write should surface as staleness, not a
      // leak refusal) and BEFORE anything durable — writeFile is the first
      // side effect below, and mintConsumesEdges (the other candidate
      // insertion point) runs post-commit, which is too late for a refusal.
      const gate = await checkLeakGate({
        visibility: params.visibility,
        leakGate: params.leakGate,
        hasAccessContext: params.hasAccessContext,
        runId: params.runId,
      });
      if (gate.outcome === "refuse") {
        await recordProvenance(params.vaultRoot, {
          tool: params.tool,
          file: params.relPath,
          agent: params.agent,
          ...(params.principal ? { principal: params.principal } : {}),
          ...(params.runId ? { run_id: params.runId } : {}),
          action: "rejected_leak",
          reason: gate.reason,
        });
        return err(new Error(`${LEAK_GATE_PREFIX} ${params.relPath}: ${gate.reason}`));
      }

      await mkdir(dirname(params.absPath), { recursive: true });
      await writeFile(params.absPath, params.fileText, "utf-8");

      const indexed = await indexDocument(params.vaultRoot, params.relPath);
      // Tell the fs.watch reactive indexer (search/watcher.ts) that this
      // path was just written by Daftari itself, so the chokidar `add` /
      // `change` event the writeFile above will trigger is dropped instead
      // of queuing a redundant indexDocument() call. The TTL is short
      // (~1s), so a *real* external edit that lands a moment later is at
      // worst skipped once and picked up by the next edit — last-writer
      // wins, like every other path here.
      noteSelfWrite(params.absPath);

      let commitHash: string | null = null;
      let commitError: Error | null = null;
      if (params.autoCommit) {
        const identity = commitIdentity(params.agent, params.principal);
        const committed = await commit(
          params.vaultRoot,
          [params.relPath],
          params.commitMessage + identity.trailer,
          identity.author,
          { gitDir: params.gitDir },
        );
        if (committed.ok) commitHash = committed.value.hash;
        // A commit failure does NOT short-circuit: the file is on disk and
        // indexed, so the durable write still gets its provenance entry
        // (flagged uncommitted via `reason`) and its consumes edges — a
        // hole in the ledger where a real mutation happened is worse than a
        // dirty-uncommitted window. The error is returned after.
        else commitError = committed.error;
      }

      const provenanceReason = [
        params.reason,
        commitError ? `commit failed: ${commitError.message}` : undefined,
      ]
        .filter((part) => part !== undefined)
        .join("; ");
      await recordProvenance(params.vaultRoot, {
        tool: params.tool,
        file: params.relPath,
        agent: params.agent,
        ...(params.principal ? { principal: params.principal } : {}),
        ...(params.runId ? { run_id: params.runId } : {}),
        ...(params.bodyChanged !== undefined ? { body_changed: params.bodyChanged } : {}),
        action: params.action,
        frontmatter_diff: frontmatterDiff(params.oldFrontmatter, params.newFrontmatter),
        ...(provenanceReason ? { reason: provenanceReason } : {}),
      });

      // #233: a run-correlated write compiles its input set — every path the
      // run read beforehand becomes a consumes edge. Best-effort like the
      // provenance/index steps: the write is already durable, and the graph
      // is advisory substrate, so a mint failure never fails the write.
      if (params.runId) {
        await mintConsumesEdges(params.vaultRoot, {
          artifact: params.relPath,
          runId: params.runId,
        });
      }

      if (commitError) {
        return err(uncommittedWrite(`${params.relPath} was written and indexed`, commitError));
      }

      return ok({
        path: params.relPath,
        action: params.action,
        commit: commitHash,
        committed: params.autoCommit,
        status: params.newFrontmatter.status,
        updated: params.newFrontmatter.updated,
        validation: params.validation,
        indexUpdated: indexed.ok,
        ...(gate.outcome === "warn"
          ? {
              leak_warning:
                `this run read ${gate.count} private source(s) this session before ` +
                `writing into a shared vault (leak_gate.mode: "warn" — the write landed anyway)`,
            }
          : {}),
      });
    } finally {
      releaseLock(lockDb, params.relPath, holder);
    }
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return err(new Error(`write failed: ${reason}`));
  } finally {
    lockDb.close();
  }
}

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

// Reads the optional `base_version` optimistic-concurrency token. Absent, null,
// or an empty string all resolve to `undefined` ("not provided") — an empty
// string is treated as omitted, defensive against clients sending a blank. A
// non-string value is a hard error.
function readBaseVersion(
  args: Record<string, unknown>,
  tool: string,
): Result<string | undefined, Error> {
  const v = args.base_version;
  if (v === undefined || v === null) return ok(undefined);
  if (typeof v !== "string") {
    return err(new Error(`${tool}: 'base_version' must be a string`));
  }
  return ok(v.length === 0 ? undefined : v);
}

// #235: a propose-only role cannot mutate the vault directly. vault_write
// coerces into a staged proposal (see vaultWrite); every OTHER write tool is
// denied with a pointer to the staging surface. Structural enforcement — the
// permission layer decides, not convention.
function denyIfProposeOnly(access: AccessContext | undefined, tool: string): Result<void, Error> {
  if (access && isProposeOnly(access.role)) {
    return err(
      new Error(
        `${tool}: role '${access.roleName}' is propose-only — direct writes are ` +
          `disabled. Propose the change instead: vault_write stages a 'write' ` +
          `proposal, and vault_stage_action stages lifecycle actions ` +
          `(promote, deprecate, supersede, unsupersede, merge, confidence-up) for ratification.`,
      ),
    );
  }
  return ok(undefined);
}

// The uniform RBAC write gate. One helper because the denial string is part
// of the tool contract — every write tool emits the identical message shape,
// and it must never leak more than the collection name.
export function requireWriteAccess(
  access: AccessContext | undefined,
  collection: string,
): Result<void, Error> {
  if (access && !canWrite(access.role, collection)) {
    return err(
      new Error(
        `access denied: role '${access.roleName}' cannot write to ` + `collection '${collection}'`,
      ),
    );
  }
  return ok(undefined);
}

// `canonical` is the vault vouching for a document, and the `promote` grant is
// what authorizes that (docs/file-format.md). A write whose post-state is
// canonical while the prior state was not (or there was no prior doc) is a
// promote by another name, so it needs the grant on every write path, not only
// vault_promote. Callers judge the MERGED post-state, so an inherited status
// counts. Editing an already-canonical doc without changing its status is not
// a transition and stays open to writers. No access context (operator) passes.
// Under vault_ratify, `access` is the ratifier's, so the ratifier needs it.
//
// The rule is symmetric (bead w3wy): moving a document OUT of canonical —
// vault_deprecate, vault_supersede, a vault_merge that supersedes a canonical
// source or rewrites a canonical target's status, or a vault_write status
// change — withdraws the vault's vouching and needs the same grant, mirroring
// vault_unsupersede. Retiring a non-canonical document needs only `write`.
function requireCanonicalAuthority(
  access: AccessContext | undefined,
  oldStatus: unknown,
  newStatus: unknown,
  tool: string,
): Result<void, Error> {
  if (!access || canPromote(access.role)) return ok(undefined);
  if (newStatus === "canonical" && oldStatus !== "canonical") {
    return err(
      new Error(
        `access denied: role '${access.roleName}' cannot promote documents — ` +
          `${tool} cannot set status 'canonical'; write it as draft and use vault_promote`,
      ),
    );
  }
  if (oldStatus === "canonical" && newStatus !== "canonical") {
    return err(
      new Error(
        `access denied: role '${access.roleName}' cannot retire canonical documents — ` +
          `${tool} would move a canonical document to '${String(newStatus ?? "draft")}', ` +
          `which needs the 'promote' grant. Stage it with vault_stage_action for a ` +
          `ratifier with promote, or ask a role with promote to apply it`,
      ),
    );
  }
  return ok(undefined);
}

// Git history is the attribution layer, and the caller-supplied `agent`
// string is advisory — any authenticated principal could claim any agent.
// When an AccessContext exists the commit author is the AUTHENTICATED
// principal (matching the provenance log's ground-truth `principal` field);
// the claimed agent survives as a Daftari-Agent trailer so the advisory
// identity stays in-history. With no access context (operator/stdio), the
// agent is the only identity there is and authors the commit as before.
export function commitIdentity(
  agent: string,
  principal?: string,
): { author: string; trailer: string } {
  if (!principal || principal === agent) return { author: agent, trailer: "" };
  return { author: principal, trailer: `\n\nDaftari-Agent: ${agent}` };
}

// The one place the leak-gate rejection message prefix is defined, mirroring
// STALE_WRITE_PREFIX below. `mode: refuse` is the only mode that ever
// produces this error — `warn` lands the write with a `leak_warning` instead,
// `off` never runs the check.
export const LEAK_GATE_PREFIX = "leak gate:";

type LeakGateOutcome =
  | { outcome: "allow" }
  | { outcome: "warn"; count: number }
  | { outcome: "refuse"; reason: string };

// Cross-vault leak gate (U3): decides whether a write into `visibility`
// should be refused, landed-with-a-warning, or allowed outright, given the
// run that produced it. Never returns which private document was read —
// only a count — so a refusal surfacing in a shared context cannot itself
// leak the private source's path (spec: refusal names the run_id and count
// only).
//
// Known, accepted structural limitation: this can only see what the CURRENT
// run_id read. An agent that reads a private source under run R and then
// writes under a DIFFERENT run_id R2 is not caught — the ledger has nothing
// under R2 to find. Closing that gap needs a stronger caller-identity signal
// than the free-text, caller-supplied run_id this gate is built on.
async function checkLeakGate(params: {
  visibility: VaultVisibility;
  leakGate: LeakGateConfig;
  hasAccessContext: boolean;
  runId?: string;
}): Promise<LeakGateOutcome> {
  const mode = params.leakGate.mode;
  if (mode === "off") return { outcome: "allow" };
  if (params.visibility !== "shared") return { outcome: "allow" };
  // Operator servers (no AccessContext) bypass the gate entirely, matching
  // the existing operator-bypass convention on the foreign-position check
  // above (`if (access && ...)`) — there is no authenticated agent identity
  // to hold accountable for an omitted run_id.
  if (!params.hasAccessContext) return { outcome: "allow" };

  if (!params.runId) {
    // An agent caller writing into a shared vault with no run_id at all
    // cannot be checked against the ledger — and omitting run_id is exactly
    // how an agent would dodge this gate if silence were allowed to pass.
    // `refuse` treats "cannot verify" as "deny"; `warn` has nothing to warn
    // about and lets the write through unannotated.
    if (mode === "refuse") {
      return {
        outcome: "refuse",
        reason:
          "no run_id was supplied for a write into a shared vault — cannot verify " +
          "this run read no private source, so the write is refused",
      };
    }
    return { outcome: "allow" };
  }

  const ledgerPath = leakLedgerPath(params.leakGate.sessionLedgerPath);

  if (mode === "refuse") {
    // Fail-closed: a ledger the gate cannot read is treated as a possible
    // leak, not an absence of one. privateReadsForRun's fail-OPEN posture
    // (used by warn mode and by the read/search instrumentation) is
    // deliberately not used here — see privateReadsForRunStrict's docs.
    const scanned = await privateReadsForRunStrict(ledgerPath, params.runId);
    if (!scanned.ok) {
      return {
        outcome: "refuse",
        reason:
          `the leak ledger could not be read (${scanned.error.message}) — cannot ` +
          `verify run ${params.runId} read no private source, so the write into ` +
          "this shared vault is refused",
      };
    }
    if (scanned.value.count > 0) {
      return {
        outcome: "refuse",
        reason:
          `run ${params.runId} read ${scanned.value.count} private-visibility source(s) ` +
          "this session — refusing to write that into a shared vault",
      };
    }
    return { outcome: "allow" };
  }

  // mode === "warn": best-effort, never blocks. A ledger read failure
  // degrades to "nothing seen" (privateReadsForRun's own fail-open
  // contract) — appropriate here because warn mode's whole point is to
  // never refuse a write.
  const scanned = await privateReadsForRun(ledgerPath, params.runId);
  if (scanned.count > 0) return { outcome: "warn", count: scanned.count };
  return { outcome: "allow" };
}

// The one place the stale-rejection message prefix is defined: the producer
// (performWrite's base_version check) and the classifier below must agree,
// or retryOnStale silently stops retrying and the lost-update race returns.
export const STALE_WRITE_PREFIX = "stale write:";

// Only the writer can attest that every file landed. Both performWrite and
// vaultMerge mark Git failures after bookkeeping so ratification cannot
// mistake them for a retryable refusal. Never classify by the error text.
const landedCommitFailure = Symbol("landedCommitFailure");

function uncommittedWrite(description: string, cause: Error): Error {
  const failure = new Error(`${description} but the git commit failed: ${cause.message}`);
  return Object.assign(failure, { [landedCommitFailure]: true });
}

export function isLandedCommitFailure(error: Error): boolean {
  return landedCommitFailure in error;
}

// A stale-write rejection from performWrite (base_version mismatch, above).
// The ONE retryable failure: the rejection proves nothing was written,
// committed, or indexed, so reload-and-recompute is always safe.
export function isStaleWriteError(e: Error): boolean {
  return !isLandedCommitFailure(e) && e.message.startsWith(STALE_WRITE_PREFIX);
}

// Runs `attempt` and, when it fails with a stale-write rejection, runs it
// again (once). Each attempt must load its target fresh and recompute the
// mutation from the reloaded document — sound only for tools whose new
// frontmatter is a pure function of the load (assert/consolidate), never for
// callers carrying externally-composed content, whose base_version conflicts
// belong to the caller. Non-stale failures (lock contention stays fail-fast,
// slice-3 §3.5) are returned unchanged.
export async function retryOnStale<T>(
  attempt: () => Promise<Result<T, Error>>,
): Promise<Result<T, Error>> {
  const first = await attempt();
  if (first.ok || !isStaleWriteError(first.error)) return first;
  return attempt();
}

// The dispatcher for the other frontmatter-only lifecycle tools (promote,
// deprecate, set_confidence, set_tier, append): each accepts an OPTIONAL
// caller-supplied base_version, unlike assert/consolidate above which never
// expose one. The two cases behave differently on purpose:
//
//   - explicit base_version: this is the CALLER's optimistic-concurrency
//     token, composed against content the caller itself read. A stale
//     rejection here is the caller's own mistake — it must fail loudly
//     WITHOUT a hidden retry, so the caller re-reads and resubmits against
//     the winner's content (retrying transparently would silently discard
//     work the caller may have composed by hand).
//   - omitted base_version: `attempt` fills it in internally from the
//     load-time contentHash (TargetDocument.contentHash), and because these
//     tools' new frontmatter is a pure function of that load, one transparent
//     retry via retryOnStale is sound — the same guarantee assert/consolidate
//     rely on above.
export async function retryOnStaleIfDefaulted<T>(
  explicitBaseVersion: string | undefined,
  attempt: () => Promise<Result<T, Error>>,
): Promise<Result<T, Error>> {
  if (explicitBaseVersion !== undefined) return attempt();
  return retryOnStale(attempt);
}

// The target document as the frontmatter-only lifecycle tools (promote,
// deprecate, set_confidence, set_tier, supersede) load it: canonical paths,
// parsed document, and vault config, in the shared error order — resolve,
// read (not-found named by the tool), parse, config.
export interface TargetDocument {
  relPath: string;
  absPath: string;
  parsed: ParsedDocument;
  config: DaftariConfig;
  // sha256 of the exact bytes this target was loaded from — the same token
  // vault_read returns as `version`. Tools that compute a mutation from
  // `parsed` (assert/consolidate) pass it as baseVersion so a write composed
  // against a replaced file is rejected as stale instead of clobbering it
  // (issue #14's guarantee, extended to the internal read-modify-write tools).
  contentHash: string;
}

// A target as freshly loaded, with the exact bytes `contentHash` was taken over.
export interface LoadedTarget extends TargetDocument {
  text: string;
}

export async function loadTargetDocument(
  vaultRoot: string,
  rawPath: string,
  tool: string,
): Promise<Result<LoadedTarget, Error>> {
  const resolved = resolveVaultPath(vaultRoot, rawPath);
  if (!resolved.ok) return resolved;

  const existing = await readFile(resolved.value.absPath);
  if (!existing.ok) {
    return err(new Error(`${tool}: document not found: ${rawPath}`));
  }
  const parsed = parseDocument(existing.value);
  if (!parsed.ok) return parsed;

  const config = loadConfig(vaultRoot);
  if (!config.ok) return config;

  return ok({
    // Lock key, provenance, and commit path are all keyed on the CANONICAL
    // relPath, never the raw caller string: aliased spellings of one file
    // must contend on one lock (#127/#128).
    relPath: resolved.value.relPath,
    absPath: resolved.value.absPath,
    parsed: parsed.value,
    config: config.value,
    contentHash: sha256Hex(existing.value),
    text: existing.value,
  });
}

// The shared performWrite tail for frontmatter-only mutations: body preserved
// verbatim (bodyChanged false), file text re-serialized from the new
// frontmatter over the existing content.
export function performFrontmatterWrite(opts: {
  vaultRoot: string;
  target: TargetDocument;
  agent: string;
  tool: string;
  action: WriteResult["action"];
  newFrontmatter: Frontmatter;
  commitMessage: string;
  baseVersion: string | undefined;
  access?: AccessContext;
  runId?: string;
  reason?: string;
}): Promise<Result<WriteResult, Error>> {
  const { target } = opts;
  return performWrite({
    vaultRoot: opts.vaultRoot,
    relPath: target.relPath,
    absPath: target.absPath,
    agent: opts.agent,
    tool: opts.tool,
    action: opts.action,
    fileText: serializeDocument(
      opts.newFrontmatter,
      target.parsed.content,
      target.config.schemaExtensions,
      target.parsed.raw,
    ),
    newFrontmatter: opts.newFrontmatter,
    oldFrontmatter: target.parsed.frontmatter,
    validation: target.parsed.validation,
    commitMessage: opts.commitMessage,
    autoCommit: target.config.autoCommit,
    gitDir: target.config.gitDir,
    baseVersion: opts.baseVersion,
    shadowMode: target.config.shadowMode,
    principal: opts.access?.user,
    bodyChanged: false,
    visibility: target.config.visibility,
    leakGate: target.config.leakGate,
    hasAccessContext: opts.access !== undefined,
    ...(opts.runId !== undefined ? { runId: opts.runId } : {}),
    ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
  });
}

// #643: advisory for `amends` targets that resolve to no document the caller
// can read. Best-effort like generativeDomainRefs: index unavailability
// degrades to silence.
function unresolvedAmends(
  vaultRoot: string,
  amends: string[],
  relPath: string,
  access?: AccessContext,
): string[] | null {
  if (amends.length === 0) return null;
  const db = openIndexForAccessOrNull(vaultRoot);
  if (!db) return null;
  try {
    const warnings = amends.flatMap((target) => {
      if (canonicalRel(target) === relPath) {
        return [`amends '${target}' is this document; it will not surface anywhere`];
      }
      if (sourceVerifiable(db, access, target)) return [];
      return [`amends '${target}' does not resolve to a document you can read`];
    });
    return warnings.length > 0 ? warnings : null;
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// vault_write
// ---------------------------------------------------------------------------

// Creates a new document or overwrites an existing one. The caller supplies
// the full frontmatter; `updated` and `updated_by` are always stamped by the
// server, and `created` is preserved from the existing document on an update.
// --- tier write-protection (#141) ------------------------------------------
//
// `tier: source` bodies are immutable to EVERY writer; `tier: manual` bodies
// only accept rewrites from a human:* identity. The escape hatch is
// deliberately NOT an inline force flag — a refusal that names a bypass
// parameter teaches the calling model to pass it reflexively. Instead the
// caller must demote the tier first (vault_set_tier, reason required, change
// provenance-logged), then write. Frontmatter-only writes pass unchanged, so
// curation tools (promote, deprecate, supersede, set_confidence) and tag
// edits keep working on tiered docs.

// Body equality up to a leading-newline / trailing-whitespace difference:
// gray-matter's parsed content starts with the newline after the frontmatter
// fence and serializeDocument re-adds one, so a byte comparison would flag
// every round-tripped body as changed.
function sameBody(a: string, b: string): boolean {
  const norm = (s: string) => s.replace(/^\n+/, "").replace(/\s+$/, "");
  return norm(a) === norm(b);
}

// Frontmatter equality minus the server stamps, which every write moves.
function sameFields(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const unstamped = ({ updated: _u, updated_by: _b, ...rest }: Record<string, unknown>) => rest;
  return JSON.stringify(unstamped(a)) === JSON.stringify(unstamped(b));
}

function patchChangesNothing(path: string): Error {
  return new Error(`vault_patch: this patch changes nothing in ${path}`);
}

function checkTierGuard(args: {
  tool: string;
  path: string;
  tier: Tier | null;
  oldBody: string;
  newBody: string;
  agent: string;
}): Result<void, Error> {
  const { tool, path, tier, oldBody, newBody, agent } = args;
  if (tier !== "source" && tier !== "manual") return ok(undefined);
  if (sameBody(oldBody, newBody)) return ok(undefined);
  if (tier === "source") {
    return err(
      new Error(
        `${tool}: ${path} is tier 'source' — its body is immutable. If this ` +
          `rewrite is deliberate, demote the tier first with vault_set_tier ` +
          `(a reason is required and the change is logged), then write. ` +
          `vault_append can add to it without a tier change.`,
      ),
    );
  }
  if (!agent.startsWith("human:")) {
    return err(
      new Error(
        `${tool}: ${path} is tier 'manual' — body rewrites require a ` +
          `human:* identity (got '${agent}'). vault_append can add to it.`,
      ),
    );
  }
  return ok(undefined);
}

// #4: the generative-domain documents an accumulation-domain doc references
// (typed `sources` entries plus body links), resolved against the indexed
// path universe. Advisory only — callers attach the result as
// domain_warnings; index unavailability degrades to silence.
function generativeDomainRefs(
  vaultRoot: string,
  doc: { domain: string; sources: string[]; body: string; relPath: string },
  access?: AccessContext,
): string[] | null {
  if (doc.domain !== "accumulation") return null;
  // Most accumulation writes reference nothing; skip the index entirely
  // rather than loading every vault path to resolve an empty candidate set.
  const localSources = doc.sources.filter((s) => {
    const kind = parseSourceRef(s).kind;
    return kind === "vault" || kind === "legacy";
  });
  if (localSources.length === 0 && extractLinks(doc.body).length === 0) return null;
  const db = openIndexForAccessOrNull(vaultRoot);
  if (!db) return null;
  try {
    const indexes = buildPathIndexes(allDocumentPaths(db).map((p) => ({ path: p })));
    const candidates = new Set<string>(outgoingLinkTargets(doc.body, doc.relPath, indexes));
    for (const raw of localSources) {
      const source = resolveVaultSourceRef(raw, doc.relPath, indexes.byPath, indexes.byBasename);
      const target = source.kind === "vault" ? source.target : null;
      if (target && target !== doc.relPath) candidates.add(target);
    }
    if (candidates.size === 0) return null;
    const generative = getDocumentsByPaths(db, [...candidates])
      .filter((d) => d.domain === "generative")
      .map((d) => d.path)
      // Vantage rule (#217, security review on #261): a warning names the
      // RESOLVED path and discloses the target's domain — metadata about a
      // doc the caller may not read, and resolveLink's basename fallback can
      // reveal a location the caller never typed. Targets outside the
      // caller's read scope are omitted entirely, the same rule lint's
      // domainLeaks inherits from runLint's pre-filtered doc set.
      .filter((p) => !access || sourceReadable(db, access, p))
      .sort();
    if (generative.length === 0) return null;
    return generative.map(
      (p) => `${p} is generative-domain — speculative material referenced from accumulation canon`,
    );
  } catch {
    // This runs after performWrite returned ok — the write is durable. A
    // query failure here (index rebuilt mid-query, locked db) must degrade
    // to "no warnings", never surface as a failed write to the caller.
    return null;
  } finally {
    db.close();
  }
}

// The #169 nudge, verbatim on every vault_write overwrite. One fixed string:
// the signal is the field's presence, and a stable text is grep-able in
// agent traces.
const SUPERSEDE_HINT =
  "This write replaced an existing document in place. If it records a changed " +
  "fact, prefer vault_supersede: it preserves the prior version and mints the " +
  "superseded_by edge instead of erasing lineage. Advisory only — this write " +
  "has already landed.";

export async function vaultWrite(
  vaultRoot: string,
  args: Record<string, unknown>,
  access?: AccessContext,
): Promise<Result<WriteResult, Error>> {
  return writeDocument(vaultRoot, args, access);
}

// What vault_patch hands the write core: the load its edits were computed
// from, so the merge runs against those same bytes rather than a second read,
// and what the core reports differently for a patch.
interface PatchContext {
  loadedText: string;
  reason: string;
  bodyEdits: BodyEdit[];
  patchesSources: boolean;
  patchesAmends: boolean;
}

// The one path for a full-document write. vault_patch runs through it too, so
// the merge, tier guards, hooks, pin minting, validation, foreign-position
// check, propose-only coercion, and leak gate exist exactly once.
async function writeDocument(
  vaultRoot: string,
  args: Record<string, unknown>,
  access: AccessContext | undefined,
  patch?: PatchContext,
): Promise<Result<WriteResult, Error>> {
  const tool = patch ? "vault_patch" : "vault_write";
  const ready = requireIndexReady();
  if (!ready.ok) return ready;
  const path = requireString(args, "path", tool);
  if (!path.ok) return path;
  const agent = requireString(args, "agent", tool);
  if (!agent.ok) return agent;
  const baseVersion = readBaseVersion(args, tool);
  if (!baseVersion.ok) return baseVersion;
  const runId = readRunId(args, tool);
  if (!runId.ok) return runId;
  const body = args.body;
  if (typeof body !== "string") {
    return err(new Error(`${tool} requires a string 'body' argument`));
  }
  if (args.frontmatter === null || typeof args.frontmatter !== "object") {
    return err(new Error(`${tool} requires a 'frontmatter' object argument`));
  }
  const rawFrontmatter = args.frontmatter as Record<string, unknown>;

  // RBAC is checked before any file I/O or frontmatter validation: an
  // unauthorized caller is denied without learning anything about the target.
  // The gate keys off the directory the bytes physically land in (the resolved
  // target path's top-level dir), NOT the caller-declared frontmatter.collection
  // — otherwise a role with write on collection A could write into collection B
  // by declaring `collection: A` while pointing `path` at B (S1). The declared
  // collection is allowed to differ from the physical dir (e.g. a draft staged
  // in _drafts/ that declares its destination collection); it just never widens
  // access.
  const writeGate = requireWriteAccess(access, targetCollection(vaultRoot, path.value));
  if (!writeGate.ok) return writeGate;

  const resolved = resolveVaultPath(vaultRoot, path.value);
  if (!resolved.ok) return resolved;
  const absPath = resolved.value.absPath;
  const readCurrent = async (): Promise<Result<string, Error>> =>
    patch ? ok(patch.loadedText) : readFile(absPath);

  // #235: a propose-only role's write lands as a staged `write` proposal, not
  // a mutation. Coerced EARLY — before file I/O, tier guards, hooks, or
  // validation — because all of that runs for real at ratify time when
  // vault_ratify dispatches the payload back through this tool with the
  // ratifier's access. The write grant above still scopes which collections
  // the role may propose into. Inter-proposal conflicts are checked the same
  // way vault_stage_action checks them: both proposals stay pending, a
  // tension is logged, the result names the contenders. Staged under the
  // CANONICAL relPath, matching vault_stage_action — a raw caller spelling
  // (`pricing/./x.md`) would dodge the exact-string conflict match and the
  // ratify gate's existing-doc lookup (#127/#128 rule).
  if (access && isProposeOnly(access.role)) {
    // The validation report is REAL, not fabricated: run the payload through
    // the same merge-then-validate the eventual dispatch will apply (merged
    // under any existing frontmatter, server-stamped fields defaulted), so a
    // propose-only agent gets its schema feedback NOW instead of at ratify
    // time up to ttl_days later. Advisory here — staging proceeds regardless;
    // the blocking check runs for real when vault_ratify dispatches.
    const proposeConfig = loadConfig(vaultRoot);
    if (!proposeConfig.ok) return proposeConfig;
    let previewRaw: Record<string, unknown> = { ...rawFrontmatter };
    let existingPositions: Position[] | null = null;
    const onDisk = await readCurrent();
    if (onDisk.ok) {
      const parsedExisting = parseDocument(onDisk.value);
      if (parsedExisting.ok) {
        existingPositions = parsedExisting.value.frontmatter.positions;
        const merged: Record<string, unknown> = { ...parsedExisting.value.raw };
        for (const [key, value] of Object.entries(rawFrontmatter)) {
          if (value === null) delete merged[key];
          else merged[key] = value;
        }
        previewRaw = merged;
        if (
          patch &&
          body === parsedExisting.value.content &&
          sameFields(parsedExisting.value.raw, merged)
        ) {
          return err(patchChangesNothing(path.value));
        }
      }
    }
    if (previewRaw.updated === undefined || previewRaw.updated === null) {
      previewRaw.updated = todayISO();
    }
    if (previewRaw.updated_by === undefined || previewRaw.updated_by === null) {
      previewRaw.updated_by = agent.value;
    }
    const preview = validateFrontmatter(previewRaw, proposeConfig.value.schemaExtensions);

    // R-12/LD-13: die at stage time — cheaper than waiting for a poisoned
    // proposal to fail at ratify dispatch (which re-checks authoritatively
    // through the direct path above).
    if (existingPositions != null) {
      const previewViolation = foreignPositionViolation(
        existingPositions,
        preview.frontmatter.positions,
        access.user,
      );
      if (previewViolation) {
        return err(
          new Error(
            `${tool} (stage preview): ${previewViolation} — another principal's ` +
              `position entries can only be superseded by their own new position ` +
              `(vault_assert) or edited by their holder`,
          ),
        );
      }
    }

    const staged = await stageActionWithConflictCheck(vaultRoot, {
      actionType: "write",
      targetPath: resolved.value.relPath,
      proposedBy: agent.value,
      rationale:
        typeof args.reason === "string" && args.reason.trim().length > 0
          ? args.reason.trim()
          : `propose-only role '${access.roleName}': write staged for ratification`,
      // body_edits is display-only for the ratifier, like repin's replacements;
      // ratify dispatches the full computed body.
      proposedDiff: {
        frontmatter: rawFrontmatter,
        body,
        ...(patch ? { body_edits: patch.bodyEdits } : {}),
      },
      // LD-13 ratify staleness guard (same one-line capture as vault_assert's
      // propose-only branch): anchor to the bytes `onDisk` was read from above,
      // so a ratify replay against a document that changed since staging fails
      // loudly as a stale write instead of silently overwriting the change.
      // Undefined for a create (onDisk not ok — no prior version to anchor to;
      // create-vs-create races are out of scope here, same as today).
      ...(onDisk.ok ? { baseVersion: sha256Hex(onDisk.value) } : {}),
      ...(runId.value !== undefined ? { runId: runId.value } : {}),
    });
    if (!staged.ok) return staged;
    return ok({
      path: resolved.value.relPath,
      action: "staged",
      commit: null,
      committed: false,
      status: "pending",
      updated: todayISO(),
      validation: preview.report,
      indexUpdated: false,
      staged_id: staged.value.id,
      expires_at: staged.value.expires_at,
      conflicts_with: staged.value.conflicts_with,
      tension_id: staged.value.tension_id,
      ...(staged.value.tension_error ? { tension_error: staged.value.tension_error } : {}),
    });
  }

  const existing = await readCurrent();
  let oldFrontmatter: Frontmatter | null = null;
  let oldRaw: Record<string, unknown> | null = null;
  let oldContent = "";
  if (existing.ok) {
    const parsed = parseDocument(existing.value);
    if (!parsed.ok) {
      // The file exists but its frontmatter does not parse. Treating this as a
      // create would silently overwrite — and discard — whatever the document
      // already holds, the exact field-loss class #113 is about. Refuse loudly
      // instead: the caller must repair or remove the file before a write can
      // proceed.
      return err(
        new Error(
          `${tool}: ${path.value} exists but its frontmatter could not be ` +
            `parsed (${parsed.error.message}); refusing to overwrite it. ` +
            `Fix or remove the file first.`,
        ),
      );
    }
    oldFrontmatter = parsed.value.frontmatter;
    oldRaw = parsed.value.raw;
    oldContent = parsed.value.content;
  }
  const isUpdate = oldFrontmatter !== null;
  const hookOperation: HookOperation = isUpdate ? "update" : "create";

  if (isUpdate && oldFrontmatter) {
    const guard = checkTierGuard({
      tool,
      path: path.value,
      tier: oldFrontmatter.tier,
      oldBody: oldContent,
      newBody: body,
      agent: agent.value,
    });
    if (!guard.ok) return guard;
  }

  // On update, merge the document's existing frontmatter under the payload, so
  // a tool-mediated write never silently drops a field the author put there
  // (#113). `oldRaw` is the frontmatter exactly as parsed — built-in fields,
  // declared schema extensions, and undeclared custom keys alike (unlike
  // `oldFrontmatter`, which the validator coerces down to the built-in set).
  // Every existing key is preserved; a key the payload supplies wins; an
  // explicit null in the payload removes the key (opt-in deletion). The merged
  // object is written back into `rawFrontmatter` in place, so transform hooks,
  // validation, and serialization all operate on it. The create path is
  // unchanged — there is no existing frontmatter to preserve.
  //
  // Field-aware special cases (6mf.4 R2, R6, R7):
  //   `readers` and `reader_lineage` are append-only provenance fields; instead
  //   of letting the payload win, we union existing ∪ payload at land time.
  //   This fixes the clobber without any writer having to read the doc first.
  //   Null-delete is evaluated BEFORE the union (R7 escape hatch preserved).
  //   Non-array on-disk lineage is filtered as absent, never bricks a write.
  //   After the union, the 6mf.1 rule applies: >1 distinct reader ⇒ drop all
  //   scalar reader_* fields from the merged raw.
  if (isUpdate && oldRaw !== null) {
    const merged: Record<string, unknown> = { ...oldRaw };

    // Step 1: apply null-delete and regular payload keys (null-delete first).
    for (const [key, value] of Object.entries(rawFrontmatter)) {
      if (value === null) {
        delete merged[key];
      } else if (key === "readers" || key === "reader_lineage") {
        // Defer these — handled below as append-only union.
        // (We do NOT write them here yet; we'll union after the loop.)
      } else {
        merged[key] = value;
      }
    }

    // Step 2: field-aware union for readers / reader_lineage.
    // Only runs when NOT null-deleted (null case handled above).
    const readersNulled = rawFrontmatter.readers === null;
    const lineageNulled = rawFrontmatter.reader_lineage === null;

    if (!readersNulled && !lineageNulled) {
      // Union readers[]
      const existingReaders = Array.isArray(merged.readers)
        ? (merged.readers as unknown[]).filter((r): r is string => typeof r === "string")
        : [];
      const payloadReaders =
        "readers" in rawFrontmatter && Array.isArray(rawFrontmatter.readers)
          ? (rawFrontmatter.readers as unknown[]).filter((r): r is string => typeof r === "string")
          : null;
      if (payloadReaders !== null) {
        const unioned: string[] = [...existingReaders];
        for (const r of payloadReaders) {
          if (!unioned.includes(r)) unioned.push(r);
        }
        merged.readers = unioned;
      }

      // Union reader_lineage[]
      let existingLineage = Array.isArray(merged.reader_lineage)
        ? (merged.reader_lineage as unknown[]).filter((e): e is string => typeof e === "string")
        : []; // malformed (non-array) treated as absent (R7)

      // Lazy backfill (6mf.4 R8): if the existing doc has readers[] but NO
      // reader_lineage yet, synthesize one `ingest` entry per reader at
      // doc.created so the lineage history isn't blank. Only when lineage is
      // absent — docs that already have lineage are not re-synthesized. Docs
      // with no readers at all (human/legacy) get no fabricated ingest entries.
      if (existingLineage.length === 0 && existingReaders.length > 0) {
        const createdTs =
          typeof merged.created === "string" && merged.created.length >= 10
            ? `${merged.created.slice(0, 10)}T00:00:00Z`
            : new Date().toISOString();
        existingLineage = existingReaders.map((r) => encodeLineageEntry(createdTs, "ingest", r));
      }

      const payloadLineage =
        "reader_lineage" in rawFrontmatter && Array.isArray(rawFrontmatter.reader_lineage)
          ? (rawFrontmatter.reader_lineage as unknown[]).filter(
              (e): e is string => typeof e === "string",
            )
          : null;
      if (payloadLineage !== null) {
        merged.reader_lineage = unionLineage(existingLineage, payloadLineage);
        // Recompute readers[] from the unioned lineage to keep the invariant:
        // readers[] == dedupe(reader-part of reader_lineage). Only when a
        // lineage is being written — if neither source has a lineage, readers[]
        // stays as the simpler union computed above.
        const lineageDerivedReaders = readersFromLineage(merged.reader_lineage as string[]);
        if (lineageDerivedReaders.length > 0) {
          // Lineage-derived readers may include readers that aren't in lineage
          // entries yet (e.g. readers[] added without a lineage entry). Merge:
          // start from lineage-derived, then add any extras from merged.readers.
          const lineageSet = new Set(lineageDerivedReaders);
          const extras = (Array.isArray(merged.readers) ? (merged.readers as string[]) : []).filter(
            (r) => !lineageSet.has(r),
          );
          merged.readers = [...lineageDerivedReaders, ...extras];
        }
      }

      // Step 3: 6mf.1 scalar-drop rule — if unioned readers > 1, drop scalars.
      const finalReaders = Array.isArray(merged.readers) ? (merged.readers as string[]) : [];
      if (finalReaders.length > 1) {
        const READER_SCALAR_FIELDS = [
          "reader_model",
          "reader_served_model",
          "reader_temperature",
          "reader_via_retry",
          "reader_prompt_version",
          "reader_chunk_window",
          "reader_input_cap",
        ];
        for (const field of READER_SCALAR_FIELDS) delete merged[field];
      }
    }

    for (const key of Object.keys(rawFrontmatter)) delete rawFrontmatter[key];
    Object.assign(rawFrontmatter, merged);
  }

  // #141: a protected doc's tier only changes via vault_set_tier. Allowing it
  // here would let a frontmatter-only write (which sameBody waves through)
  // demote the tier — dodging set_tier's reason requirement and manual's
  // human gate — and then rewrite the body in a second call.
  if (
    isUpdate &&
    oldFrontmatter &&
    (oldFrontmatter.tier === "source" || oldFrontmatter.tier === "manual")
  ) {
    if (rawFrontmatter.tier !== oldFrontmatter.tier) {
      return err(
        new Error(
          `${tool}: ${path.value} is tier '${oldFrontmatter.tier}' — changing ` +
            `its tier requires vault_set_tier (a reason is required` +
            `${oldFrontmatter.tier === "manual" ? ", and a human:* identity" : ""}).`,
        ),
      );
    }
  }

  // Config-declared schema extensions participate in validation and
  // serialization. A malformed config fails the write loudly, matching the
  // server's loud-config contract.
  const config = loadConfig(vaultRoot);
  if (!config.ok) return config;
  const extensions = config.value.schemaExtensions;

  // Pre-write transform hooks run BEFORE schema validation, so they can
  // derive or override built-in frontmatter fields the validator would
  // otherwise reject. Each returns a Partial<Frontmatter>; the runner merges
  // them Object.assign-style (shallow, last-writer-wins) and the result is
  // merged back into rawFrontmatter so validation, hooks, and serialization
  // all see the transformed values. A transform throw or non-object return
  // becomes a synthetic blocking issue. The loader fails loud, same as the
  // pre_write loader.
  const loadedTransformHooks = await loadPreWriteTransformHooks(
    vaultRoot,
    config.value.hooks.preWriteTransform,
  );
  if (!loadedTransformHooks.ok) return loadedTransformHooks;
  const transformResult = runPreWriteTransformHooks(loadedTransformHooks.value, rawFrontmatter, {
    path: path.value,
    operation: hookOperation,
  });
  Object.assign(rawFrontmatter, transformResult.merged);

  // Judged here — after the #113 merge (an omitted status is inherited) and
  // the transform hooks (which may set status) — so it sees the status that
  // will actually land.
  const canonicalGate = requireCanonicalAuthority(
    access,
    oldFrontmatter?.status ?? null,
    rawFrontmatter.status,
    tool,
  );
  if (!canonicalGate.ok) return canonicalGate;

  // `updated` and `updated_by` are server-managed: performWrite re-stamps them
  // unconditionally after validation. Fill them in here too, so a caller who
  // (reasonably) omits them does not trip validateFrontmatter's required-field
  // checks. Anything the caller supplied — or a transform hook produced — is
  // left alone; the post-validation stamp still wins, so behavior is unchanged
  // for callers that do supply these fields.
  if (rawFrontmatter.updated === undefined || rawFrontmatter.updated === null) {
    rawFrontmatter.updated = todayISO();
  }
  if (rawFrontmatter.updated_by === undefined || rawFrontmatter.updated_by === null) {
    rawFrontmatter.updated_by = agent.value;
  }

  // JIT anchor-pin minting (U2, R1/R2/R3): enrich shaless `describes` entries
  // with working-tree blob shas BEFORE validateFrontmatter/serialization so
  // both see the pinned values and the enriched array lands in the .md (R3).
  // Best-effort: a throw from mintDescribesPins must never fail the write (R2).
  // Propose-only path: NO minting here — the raw payload is staged verbatim;
  // minting happens when vault_ratify dispatches back through vaultWrite with
  // the ratifier's access (the isProposeOnly branch above returns early).
  let pinMintOutcome: { minted: MintedEntry[]; unresolved: UnresolvedEntry[] } | undefined;
  if (Array.isArray(rawFrontmatter.describes) && rawFrontmatter.describes.length > 0) {
    // Type-safety: describes is schema-typed string[], but the raw payload is
    // unknown[]. Non-string elements would be rejected by validateFrontmatter
    // anyway; skip minting entirely if any entry is not a string so that the
    // minted result array stays correctly parallel to the input (no reordering
    // or dropping needed).
    const allStrings = (rawFrontmatter.describes as unknown[]).every(
      (e): e is string => typeof e === "string",
    );
    if (allStrings) {
      try {
        const mintResult = await mintDescribesPins(vaultRoot, rawFrontmatter.describes as string[]);
        // Write the enriched array back so validation + serialization see it (R3).
        rawFrontmatter.describes = mintResult.entries;
        // Surface the outcome only when at least one entry was mintable
        // (null-when-silent, matching supersede_hint/domain_warnings precedent).
        if (mintResult.minted.length > 0 || mintResult.unresolved.length > 0) {
          pinMintOutcome = { minted: mintResult.minted, unresolved: mintResult.unresolved };
        }
      } catch {
        // Best-effort: mint failure is silent; write proceeds with entries as-is.
      }
    }
  }

  const { frontmatter, report } = validateFrontmatter(rawFrontmatter, extensions);

  // Pre-write hooks run after built-in schema validation has filled
  // defaults. Their issues merge into the report and are treated the same
  // way built-in issues are: any issue blocks the write. The hook loader
  // fails loud — a missing or malformed hook module is a config error.
  const loadedHooks = await loadHooks(vaultRoot, config.value.hooks.preWrite);
  if (!loadedHooks.ok) return loadedHooks;
  const hookIssues = runPreWriteHooks(loadedHooks.value, rawFrontmatter, {
    path: path.value,
    operation: hookOperation,
  });
  const mergedIssues: ValidationIssue[] = [
    ...transformResult.issues,
    ...report.issues,
    ...hookIssues,
  ];
  const mergedReport: ValidationReport = {
    valid: mergedIssues.length === 0,
    issues: mergedIssues,
  };
  if (!mergedReport.valid) {
    const summary = mergedReport.issues.map((i) => `${i.field}: ${i.message}`).join("; ");
    return err(new Error(`invalid frontmatter: ${summary}`));
  }

  // R-12/LD-13: no principal rewrites another's positions through the
  // generic write path. Checked after validation so both sides are typed
  // Position[] (raw YAML dates already normalized). Operator servers
  // (no access) bypass, matching the tier/ratify gate conventions.
  if (access && isUpdate && oldFrontmatter && oldFrontmatter.positions != null) {
    const violation = foreignPositionViolation(
      oldFrontmatter.positions,
      frontmatter.positions,
      access.user,
    );
    if (violation) {
      await recordProvenance(vaultRoot, {
        tool,
        file: resolved.value.relPath,
        agent: agent.value,
        principal: access.user,
        ...(runId.value !== undefined ? { run_id: runId.value } : {}),
        action: "rejected_foreign_position",
        reason: violation,
      });
      return err(
        new Error(
          `${tool}: ${violation} — another principal's position entries can ` +
            `only be superseded by their own new position (vault_assert) or ` +
            `edited by their holder`,
        ),
      );
    }
  }

  // Compared on the raw merged fields: the validated Frontmatter drops
  // undeclared custom keys, and those are patchable too.
  if (patch && oldRaw !== null && body === oldContent && sameFields(oldRaw, rawFrontmatter)) {
    return err(patchChangesNothing(path.value));
  }

  const stamped: Frontmatter = {
    ...frontmatter,
    created: isUpdate ? (oldFrontmatter as Frontmatter).created : frontmatter.created,
    updated: todayISO(),
    updated_by: agent.value,
  };

  const written = await performWrite({
    vaultRoot,
    // Lock key, provenance, and commit path are all keyed on the CANONICAL
    // relPath (resolved.value.relPath), never the raw caller string: aliased
    // spellings of one file must contend on one lock (#127/#128).
    relPath: resolved.value.relPath,
    absPath: resolved.value.absPath,
    agent: agent.value,
    tool,
    action: patch ? "patch" : isUpdate ? "update" : "create",
    fileText: serializeDocument(
      stamped,
      body,
      extensions,
      applyExtensionDefaults(rawFrontmatter, extensions),
    ),
    newFrontmatter: stamped,
    oldFrontmatter,
    validation: mergedReport,
    commitMessage: patch
      ? `vault_patch: ${path.value} by ${agent.value} — ${patch.reason}`
      : `vault_write: ${isUpdate ? "update" : "create"} ${path.value} ` + `by ${agent.value}`,
    autoCommit: config.value.autoCommit,
    gitDir: config.value.gitDir,
    baseVersion: baseVersion.value,
    shadowMode: config.value.shadowMode,
    principal: access?.user,
    ...(runId.value !== undefined ? { runId: runId.value } : {}),
    bodyChanged: !isUpdate || !sameBody(oldContent, body),
    visibility: config.value.visibility,
    leakGate: config.value.leakGate,
    hasAccessContext: access !== undefined,
    ...(patch ? { reason: patch.reason } : {}),
  });
  // #169: an in-place overwrite destroys the prior version's lineage, and
  // daftari HAS the preserve-not-overwrite primitive — steer toward it at
  // the moment of overwrite, the decay banner's channel: additive, advisory,
  // never blocking, never auto-minting an edge. The agent still chooses.
  // Attached here (not in performWrite) so vault_supersede and the other
  // lifecycle tools never nudge about themselves. A shadow-mode result is
  // excluded: nothing landed and nothing was replaced, so the hints' text
  // would be false. #4's domain warnings ride the same channel. pin_mint is
  // also suppressed under shadow: nothing landed on disk, so the minted sha
  // would point at a write that never happened (same logic as supersede_hint).
  if (!written.ok || written.value.shadow) return written;
  // A patch warns only about what it added, for the reason vault_append does:
  // re-warning on every unrelated field change would drown the signal.
  const warnings = generativeDomainRefs(
    vaultRoot,
    {
      domain: stamped.domain,
      sources: patch && !patch.patchesSources ? [] : (stamped.sources ?? []),
      body: patch ? patch.bodyEdits.map((e) => e.new).join("\n") : body,
      relPath: resolved.value.relPath,
    },
    access,
  );
  // A frontmatter-only patch replaces no fact, so there is no lineage to steer.
  const replacedContent = isUpdate && (!patch || patch.bodyEdits.length > 0);
  const amendsWarnings = unresolvedAmends(
    vaultRoot,
    patch && !patch.patchesAmends ? [] : (stamped.amends ?? []),
    resolved.value.relPath,
    access,
  );
  if (
    !replacedContent &&
    warnings === null &&
    amendsWarnings === null &&
    pinMintOutcome === undefined
  ) {
    return written;
  }
  return ok({
    ...written.value,
    ...(replacedContent ? { supersede_hint: SUPERSEDE_HINT } : {}),
    ...(warnings ? { domain_warnings: warnings } : {}),
    ...(amendsWarnings ? { amends_warnings: amendsWarnings } : {}),
    ...(pinMintOutcome !== undefined ? { pin_mint: pinMintOutcome } : {}),
  });
}

// ---------------------------------------------------------------------------
// vault_patch (#640)
// ---------------------------------------------------------------------------

export interface BodyEdit {
  old: string;
  new: string;
}

const MAX_BODY_EDITS = 50;

// Fields a patch refuses, each with where the change belongs. Lifecycle state
// and write protection stay with the tools that gate them, so a cheap field
// edit cannot become a promote, an unsupersede, or a tier demotion by another
// name. `collection` picks the RBAC scope every lifecycle gate keys on, which
// makes changing it a relocation rather than a correction.
const PATCH_RESERVED_FIELDS = new Map<string, string>([
  ["status", "use vault_promote, vault_deprecate, vault_supersede, or vault_unsupersede"],
  ["superseded_by", "use vault_supersede, or vault_unsupersede to reverse one"],
  ["tier", "use vault_set_tier"],
  ["collection", "it is the document's access scope; use vault_write to relocate"],
  ["positions", "use vault_assert"],
  ["org_position", "use vault_assert or vault_consolidate"],
  ["contested", "use vault_assert or vault_consolidate"],
  ["created", "it is server-managed"],
  ["updated", "it is server-managed"],
  ["updated_by", "it is server-managed"],
]);

function readPatchFields(args: Record<string, unknown>): Result<Record<string, unknown>, Error> {
  const v = args.frontmatter;
  if (v === undefined || v === null) return ok({});
  if (typeof v !== "object" || Array.isArray(v)) {
    return err(new Error("vault_patch: 'frontmatter' must be an object of fields to change"));
  }
  const fields = v as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    const owner = PATCH_RESERVED_FIELDS.get(key);
    if (owner !== undefined) {
      return err(new Error(`vault_patch: '${key}' cannot be patched — ${owner}`));
    }
  }
  return ok(fields);
}

function readBodyEdits(args: Record<string, unknown>): Result<BodyEdit[], Error> {
  const v = args.body_edits;
  if (v === undefined || v === null) return ok([]);
  if (!Array.isArray(v)) return err(new Error("vault_patch: 'body_edits' must be an array"));
  if (v.length > MAX_BODY_EDITS) {
    return err(new Error(`vault_patch: 'body_edits' holds at most ${MAX_BODY_EDITS} edits`));
  }
  const edits: BodyEdit[] = [];
  for (const [i, entry] of v.entries()) {
    const edit = entry as Partial<BodyEdit> | null;
    if (typeof edit?.old !== "string" || typeof edit.new !== "string") {
      return err(new Error(`vault_patch: body_edits[${i}] needs string 'old' and 'new'`));
    }
    if (edit.old.length === 0) {
      return err(new Error(`vault_patch: body_edits[${i}] has an empty 'old'`));
    }
    if (edit.old === edit.new) {
      return err(new Error(`vault_patch: body_edits[${i}] has identical 'old' and 'new'`));
    }
    edits.push({ old: edit.old, new: edit.new });
  }
  return ok(edits);
}

// Applies each edit to the running body, all or nothing. Errors name only the
// index and match count, never body text.
function applyBodyEdits(body: string, edits: BodyEdit[]): Result<string, Error> {
  let out = body;
  for (const [i, edit] of edits.entries()) {
    const matches = out.split(edit.old).length - 1;
    if (matches !== 1) {
      return err(
        new Error(
          `vault_patch: body_edits[${i}] matched ${matches} times; 'old' must match ` +
            "exactly once. Re-read the document, or widen 'old' with surrounding text.",
        ),
      );
    }
    const at = out.indexOf(edit.old);
    out = out.slice(0, at) + edit.new + out.slice(at + edit.old.length);
  }
  return ok(out);
}

// A patch is composed against content the caller read, so it needs read as
// well as write. role.read and role.write are independent, and without this a
// write-only role could use 'old' matching as a content oracle.
function requirePatchAccess(
  access: AccessContext | undefined,
  collection: string,
): Result<void, Error> {
  const writable = requireWriteAccess(access, collection);
  if (!writable.ok) return writable;
  if (access && !canRead(access.role, collection)) {
    return err(
      new Error(`access denied: role '${access.roleName}' cannot read collection '${collection}'`),
    );
  }
  return ok(undefined);
}

// Changes named frontmatter fields and exact-match body spans, leaving the rest
// of the document as it is. Update-only: the target must already exist. The
// caller sends the change, not the document; everything past the edit runs
// through writeDocument.
export async function vaultPatch(
  vaultRoot: string,
  args: Record<string, unknown>,
  access?: AccessContext,
): Promise<Result<WriteResult, Error>> {
  const ready = requireIndexReady();
  if (!ready.ok) return ready;
  const path = requireString(args, "path", "vault_patch");
  if (!path.ok) return path;
  const agent = requireString(args, "agent", "vault_patch");
  if (!agent.ok) return agent;
  const reason = requireString(args, "reason", "vault_patch");
  if (!reason.ok) return reason;
  const baseVersion = readBaseVersion(args, "vault_patch");
  if (!baseVersion.ok) return baseVersion;
  const runId = readRunId(args, "vault_patch");
  if (!runId.ok) return runId;
  const fields = readPatchFields(args);
  if (!fields.ok) return fields;
  const edits = readBodyEdits(args);
  if (!edits.ok) return edits;
  if (Object.keys(fields.value).length === 0 && edits.value.length === 0) {
    return err(new Error("vault_patch requires 'frontmatter' fields or 'body_edits' to change"));
  }

  // Path math only, so denial reveals nothing about the target. The declared
  // collection is gated after load, the convention every read filter honors.
  const physicalGate = requirePatchAccess(access, targetCollection(vaultRoot, path.value));
  if (!physicalGate.ok) return physicalGate;

  // The edits are anchored on content, not offsets: after a reload each one
  // still matches exactly once or fails loudly, so the one transparent retry
  // of an omitted base_version recomputes safely.
  const attemptPatch = async (): Promise<Result<WriteResult, Error>> => {
    const target = await loadTargetDocument(vaultRoot, path.value, "vault_patch");
    if (!target.ok) return target;
    const { parsed, relPath, contentHash, config, text } = target.value;

    const declaredGate = requirePatchAccess(access, collectionOf(relPath, parsed.frontmatter));
    if (!declaredGate.ok) return declaredGate;

    // Checked before the edits: against moved content an 'old' may simply fail
    // to match, which would hide the real cause. Shadow mode has no mutation
    // to guard, same as performWrite.
    if (
      baseVersion.value !== undefined &&
      baseVersion.value !== contentHash &&
      !config.shadowMode
    ) {
      return rejectStale({
        vaultRoot,
        relPath,
        tool: "vault_patch",
        agent: agent.value,
        baseVersion: baseVersion.value,
        currentHash: contentHash,
        ...(access ? { principal: access.user } : {}),
        ...(runId.value !== undefined ? { runId: runId.value } : {}),
      });
    }

    const body = applyBodyEdits(parsed.content, edits.value);
    if (!body.ok) return body;

    return writeDocument(
      vaultRoot,
      {
        path: path.value,
        agent: agent.value,
        reason: reason.value,
        // Copied per attempt: the core merges into this object in place.
        frontmatter: { ...fields.value },
        body: body.value,
        base_version: baseVersion.value ?? contentHash,
        ...(runId.value !== undefined ? { run_id: runId.value } : {}),
      },
      access,
      {
        loadedText: text,
        reason: reason.value,
        bodyEdits: edits.value,
        patchesSources: "sources" in fields.value,
        patchesAmends: "amends" in fields.value,
      },
    );
  };

  return retryOnStaleIfDefaulted(baseVersion.value, attemptPatch);
}

// ---------------------------------------------------------------------------
// vault_append
// ---------------------------------------------------------------------------

// Appends a markdown section to an existing document's body, leaving the
// frontmatter intact apart from the stamped `updated` / `updated_by` fields.
export async function vaultAppend(
  vaultRoot: string,
  args: Record<string, unknown>,
  access?: AccessContext,
): Promise<Result<WriteResult, Error>> {
  const ready = requireIndexReady();
  if (!ready.ok) return ready;
  const path = requireString(args, "path", "vault_append");
  if (!path.ok) return path;
  const agent = requireString(args, "agent", "vault_append");
  if (!agent.ok) return agent;
  const section = requireString(args, "section", "vault_append");
  if (!section.ok) return section;
  const baseVersion = readBaseVersion(args, "vault_append");
  if (!baseVersion.ok) return baseVersion;
  const runId = readRunId(args, "vault_append");
  if (!runId.ok) return runId;
  const proposeGate = denyIfProposeOnly(access, "vault_append");
  if (!proposeGate.ok) return proposeGate;

  // Read-modify-write over the loaded document — see retryOnStaleIfDefaulted
  // above. An explicit base_version passes straight through (one attempt,
  // loud stale rejection); an omitted one defaults to the load-time
  // contentHash and gets one transparent retry, recomputing the appended
  // body and frontmatter from the reload — sound because both are pure
  // functions of the load — so a concurrent vault_assert's positions array is
  // never silently erased, and two concurrent appends never silently drop
  // one section.
  type AppendAttempt = { written: WriteResult; domain: string };

  const physicalGate = requireWriteAccess(access, targetCollection(vaultRoot, path.value));
  if (!physicalGate.ok) return physicalGate;

  const attemptAppend = async (): Promise<Result<AppendAttempt, Error>> => {
    const target = await loadTargetDocument(vaultRoot, path.value, "vault_append");
    if (!target.ok) return target;
    const extensions = target.value.config.schemaExtensions;

    const oldFrontmatter = target.value.parsed.frontmatter;
    const rbac = requireWriteAccess(access, collectionOf(target.value.relPath, oldFrontmatter));
    if (!rbac.ok) return rbac;
    const newFrontmatter: Frontmatter = {
      ...oldFrontmatter,
      updated: todayISO(),
      updated_by: agent.value,
    };
    const newBody = `${target.value.parsed.content.replace(/\s+$/, "")}\n\n${section.value.trim()}\n`;

    // Pre-write transform hooks run before the pre_write validators; their
    // Partial<Frontmatter> patch is merged Object.assign-style into the
    // post-stamp frontmatter so the validators below see the transformed
    // values. A transform throw or non-object return blocks the append.
    const loadedTransformHooks = await loadPreWriteTransformHooks(
      vaultRoot,
      target.value.config.hooks.preWriteTransform,
    );
    if (!loadedTransformHooks.ok) return loadedTransformHooks;
    const transformResult = runPreWriteTransformHooks(
      loadedTransformHooks.value,
      newFrontmatter as unknown as Record<string, unknown>,
      { path: path.value, operation: "append" },
    );
    Object.assign(newFrontmatter, transformResult.merged);

    // Pre-write hooks see the post-stamp, post-transform frontmatter (the
    // same shape a subsequent vault_read would return). Issues block the
    // append, same as for vault_write.
    const loadedHooks = await loadHooks(vaultRoot, target.value.config.hooks.preWrite);
    if (!loadedHooks.ok) return loadedHooks;
    const hookIssues = runPreWriteHooks(
      loadedHooks.value,
      newFrontmatter as unknown as Record<string, unknown>,
      { path: path.value, operation: "append" },
    );
    const appendIssues = [...transformResult.issues, ...hookIssues];
    if (appendIssues.length > 0) {
      const summary = appendIssues.map((i) => `${i.field}: ${i.message}`).join("; ");
      return err(new Error(`invalid frontmatter: ${summary}`));
    }

    const written = await performWrite({
      vaultRoot,
      // Lock key, provenance, and commit path are all keyed on the CANONICAL
      // relPath, never the raw caller string: aliased spellings of one file
      // must contend on one lock (#127/#128).
      relPath: target.value.relPath,
      absPath: target.value.absPath,
      agent: agent.value,
      tool: "vault_append",
      action: "append",
      fileText: serializeDocument(newFrontmatter, newBody, extensions, target.value.parsed.raw),
      newFrontmatter,
      oldFrontmatter,
      validation: target.value.parsed.validation,
      commitMessage: `vault_append: ${path.value} by ${agent.value}`,
      autoCommit: target.value.config.autoCommit,
      gitDir: target.value.config.gitDir,
      baseVersion: baseVersion.value ?? target.value.contentHash,
      shadowMode: target.value.config.shadowMode,
      principal: access?.user,
      ...(runId.value !== undefined ? { runId: runId.value } : {}),
      bodyChanged: true,
      visibility: target.value.config.visibility,
      leakGate: target.value.config.leakGate,
      hasAccessContext: access !== undefined,
    });
    if (!written.ok) return written;
    return ok({ written: written.value, domain: newFrontmatter.domain });
  };

  const attempt = await retryOnStaleIfDefaulted(baseVersion.value, attemptAppend);
  if (!attempt.ok) return attempt;
  const { written, domain } = attempt.value;
  // #4: an appended section can introduce body links into generative-domain
  // docs — same advisory channel as vault_write, scoped to what THIS append
  // added: only the new section is scanned (a doc that already leaned on
  // generative material warned at write time; re-warning on every later,
  // unrelated append would drown the signal), and sources are skipped
  // entirely because an append cannot change frontmatter.
  if (written.shadow) return ok(written);
  const appendWarnings = generativeDomainRefs(
    vaultRoot,
    {
      domain,
      sources: [],
      body: section.value,
      relPath: written.path,
    },
    access,
  );
  if (appendWarnings === null) return ok(written);
  return ok({ ...written, domain_warnings: appendWarnings });
}

// ---------------------------------------------------------------------------
// vault_promote
// ---------------------------------------------------------------------------

// Promotes a draft document to canonical. Promotion is deliberate: it is only
// reachable through this tool, and it refuses unless the document's
// frontmatter is complete and a confidence level has been explicitly set.
export async function vaultPromote(
  vaultRoot: string,
  args: Record<string, unknown>,
  access?: AccessContext,
): Promise<Result<WriteResult, Error>> {
  const ready = requireIndexReady();
  if (!ready.ok) return ready;
  const proposeGate = denyIfProposeOnly(access, "vault_promote");
  if (!proposeGate.ok) return proposeGate;
  const path = requireString(args, "path", "vault_promote");
  if (!path.ok) return path;
  const agent = requireString(args, "agent", "vault_promote");
  if (!agent.ok) return agent;
  const runId = readRunId(args, "vault_promote");
  if (!runId.ok) return runId;
  const baseVersion = readBaseVersion(args, "vault_promote");
  if (!baseVersion.ok) return baseVersion;

  if (access && !canPromote(access.role)) {
    return err(new Error(`access denied: role '${access.roleName}' cannot promote documents`));
  }
  const physicalGate = requireWriteAccess(access, targetCollection(vaultRoot, path.value));
  if (!physicalGate.ok) return physicalGate;

  // Read-modify-write over the loaded frontmatter — see
  // retryOnStaleIfDefaulted above. An explicit base_version passes straight
  // through (one attempt, loud stale rejection); an omitted one defaults to
  // the load-time contentHash and gets one transparent retry, so a concurrent
  // vault_assert's positions array is never silently erased by a clean
  // promote commit.
  const attemptPromote = async (): Promise<Result<WriteResult, Error>> => {
    const target = await loadTargetDocument(vaultRoot, path.value, "vault_promote");
    if (!target.ok) return target;

    const oldFrontmatter = target.value.parsed.frontmatter;
    const rbac = requireWriteAccess(access, collectionOf(target.value.relPath, oldFrontmatter));
    if (!rbac.ok) return rbac;
    if (oldFrontmatter.status !== "draft") {
      return err(
        new Error(
          `vault_promote: only draft documents can be promoted ` +
            `(${path.value} is '${oldFrontmatter.status}')`,
        ),
      );
    }
    if (!target.value.parsed.validation.valid) {
      const summary = target.value.parsed.validation.issues
        .map((i) => `${i.field}: ${i.message}`)
        .join("; ");
      return err(new Error(`vault_promote: frontmatter is incomplete: ${summary}`));
    }
    // `confidence set` — the document must declare a confidence explicitly, not
    // ride on the validator's default.
    const rawConfidence = target.value.parsed.raw.confidence;
    if (
      typeof rawConfidence !== "string" ||
      !(CONFIDENCES as readonly string[]).includes(rawConfidence)
    ) {
      return err(new Error("vault_promote: confidence must be set before promotion"));
    }

    return performFrontmatterWrite({
      vaultRoot,
      target: target.value,
      agent: agent.value,
      tool: "vault_promote",
      action: "promote",
      newFrontmatter: {
        ...oldFrontmatter,
        status: "canonical",
        updated: todayISO(),
        updated_by: agent.value,
      },
      commitMessage: `vault_promote: ${path.value} draft→canonical by ${agent.value}`,
      baseVersion: baseVersion.value ?? target.value.contentHash,
      access,
      ...(runId.value !== undefined ? { runId: runId.value } : {}),
    });
  };

  return retryOnStaleIfDefaulted(baseVersion.value, attemptPromote);
}

// ---------------------------------------------------------------------------
// downstream dependents advisory helper
// ---------------------------------------------------------------------------

// Builds the downstream dependents advisory for a retracted doc (deprecated
// or superseded). Best-effort: returns null when docs can't be loaded so the
// caller can omit `dependents` without failing the write.
//
// When `access` is provided, the blast is computed over the docs the role can
// read (computeBlastForReader) and the hidden remainder is coarsened. Without
// access, all downstream docs are returned and hidden_downstream is "none".
async function buildDependentsAdvisory(
  vaultRoot: string,
  retractedPath: string,
  access?: AccessContext,
): Promise<WriteResult["dependents"]> {
  const docsResult = await loadDocuments(vaultRoot);
  if (!docsResult.ok) return undefined;
  const docs = docsResult.value;

  const reverseSource = buildReverseSourceMap(docs);
  const reverseLink = buildReverseLinkMap(docs);
  // #217 / #84q6: the shared reader filter — distances over the readable
  // subgraph, hidden remainder coarsened. No access ⇒ nothing hidden.
  const db = access ? openIndexForAccessOrNull(vaultRoot) : null;
  try {
    const blast = computeBlastForReader(
      { seeds: [retractedPath], reverseSource, reverseLink },
      access ? (p) => sourceReadable(db, access, p) : undefined,
    );
    return {
      downstream: blast.downstream,
      primary_blast: blast.primary_blast,
      advisory_blast: blast.advisory_blast,
      hidden_downstream: blast.hidden_downstream,
    };
  } finally {
    db?.close();
  }
}

// ---------------------------------------------------------------------------
// superseded_by loop guard (#639)
// ---------------------------------------------------------------------------

// Refuses a write that would close a superseded_by loop, which leaves a topic
// with no current entry. A precondition of the edge, like "the successor must
// exist", not a curation verdict. Walks only what the caller can read: this
// answers any writer, per pair of documents, so a refusal driven by a hidden
// hop would be an exact oracle for edges behind the ACL (2026-07-14 spec). A
// loop through a hidden hop is left to a vault_lint run that can see the hop.
async function refuseSupersedeLoop(
  vaultRoot: string,
  edits: readonly SupersedeEdit[],
  message: string,
  access?: AccessContext,
): Promise<Result<void, Error>> {
  const docs = await loadDocuments(vaultRoot);
  if (!docs.ok) return docs;
  let visible = docs.value;
  if (access) {
    const db = openIndexForAccessOrNull(vaultRoot);
    try {
      visible = visible.filter((d) => sourceReadable(db, access, d.path));
    } finally {
      db?.close();
    }
  }
  return closesSupersedeLoop(visible, edits) ? err(new Error(message)) : ok(undefined);
}

// ---------------------------------------------------------------------------
// vault_deprecate
// ---------------------------------------------------------------------------

// Marks a document deprecated. A reason is mandatory and is recorded in the
// commit message; an optional `superseded_by` points at the document that
// replaces this one.
export async function vaultDeprecate(
  vaultRoot: string,
  args: Record<string, unknown>,
  access?: AccessContext,
): Promise<Result<WriteResult, Error>> {
  const ready = requireIndexReady();
  if (!ready.ok) return ready;
  const proposeGate = denyIfProposeOnly(access, "vault_deprecate");
  if (!proposeGate.ok) return proposeGate;
  const path = requireString(args, "path", "vault_deprecate");
  if (!path.ok) return path;
  const agent = requireString(args, "agent", "vault_deprecate");
  if (!agent.ok) return agent;
  const runId = readRunId(args, "vault_deprecate");
  if (!runId.ok) return runId;
  const reason = requireString(args, "reason", "vault_deprecate");
  if (!reason.ok) return reason;
  const baseVersion = readBaseVersion(args, "vault_deprecate");
  if (!baseVersion.ok) return baseVersion;
  const boundary = readBoundary(args, "vault_deprecate");
  if (!boundary.ok) return boundary;

  let supersededBy: string | null = null;
  if (args.superseded_by !== undefined && args.superseded_by !== null) {
    if (typeof args.superseded_by !== "string") {
      return err(new Error("vault_deprecate: 'superseded_by' must be a string or null"));
    }
    supersededBy = args.superseded_by;
  }

  // Read-modify-write over the loaded frontmatter — see
  // retryOnStaleIfDefaulted above. An explicit base_version passes straight
  // through (one attempt, loud stale rejection); an omitted one defaults to
  // the load-time contentHash and gets one transparent retry, so a concurrent
  // vault_assert's positions array is never silently erased by a clean
  // deprecate commit.
  const physicalGate = requireWriteAccess(access, targetCollection(vaultRoot, path.value));
  if (!physicalGate.ok) return physicalGate;

  const attemptDeprecate = async (): Promise<Result<WriteResult, Error>> => {
    const target = await loadTargetDocument(vaultRoot, path.value, "vault_deprecate");
    if (!target.ok) return target;

    const oldFrontmatter = target.value.parsed.frontmatter;
    const rbac = requireWriteAccess(access, collectionOf(target.value.relPath, oldFrontmatter));
    if (!rbac.ok) return rbac;
    const retireGate = requireCanonicalAuthority(
      access,
      oldFrontmatter.status,
      "deprecated",
      "vault_deprecate",
    );
    if (!retireGate.ok) return retireGate;

    // Same predecessor-only handoff as vault_supersede: this writes exactly
    // the document being deprecated, which it already locks and commits.
    let validUntil: string | null = null;
    if (boundary.value !== null) {
      const closing = closingUntil(oldFrontmatter, boundary.value, "vault_deprecate", path.value);
      if (!closing.ok) return closing;
      validUntil = closing.value;
    }

    if (supersededBy !== null) {
      const successor = resolveVaultPath(vaultRoot, supersededBy);
      const loop = await refuseSupersedeLoop(
        vaultRoot,
        [[target.value.relPath, successor.ok ? successor.value.relPath : supersededBy]],
        `vault_deprecate: refused: ${path.value} is already on the superseded_by chain of ` +
          `${supersededBy}, so this would close a loop. Nothing was written.`,
        access,
      );
      if (!loop.ok) return loop;
    }

    return performFrontmatterWrite({
      vaultRoot,
      target: target.value,
      agent: agent.value,
      tool: "vault_deprecate",
      action: "deprecate",
      newFrontmatter: {
        ...oldFrontmatter,
        status: "deprecated",
        superseded_by: supersededBy,
        ...(validUntil !== null ? { valid_until: validUntil } : {}),
        updated: todayISO(),
        updated_by: agent.value,
      },
      commitMessage:
        `vault_deprecate: ${path.value} by ${agent.value} — ${reason.value}` +
        (supersededBy ? ` (superseded by ${supersededBy})` : ""),
      baseVersion: baseVersion.value ?? target.value.contentHash,
      access,
      ...(runId.value !== undefined ? { runId: runId.value } : {}),
    });
  };

  const written = await retryOnStaleIfDefaulted(baseVersion.value, attemptDeprecate);
  if (!written.ok) return written;
  // Build the downstream dependents advisory (best-effort, never fails the write).
  const dependents = await buildDependentsAdvisory(vaultRoot, path.value, access);
  // A deprecation without a successor has nothing to hint at.
  if (boundary.value === null || supersededBy === null) {
    return ok({ ...written.value, dependents });
  }
  return ok({ ...written.value, hint: boundaryHint(supersededBy, boundary.value), dependents });
}

// ---------------------------------------------------------------------------
// vault_set_confidence (§11.4)
// ---------------------------------------------------------------------------

// Changes only a document's `confidence`, leaving status and body untouched.
// A narrow tool so a calibration nudge never rides a full-document overwrite.
// A reason is mandatory — a confidence change is a claim about the document's
// trustworthiness and earns an audit trail.
export async function vaultSetConfidence(
  vaultRoot: string,
  args: Record<string, unknown>,
  access?: AccessContext,
): Promise<Result<WriteResult, Error>> {
  const ready = requireIndexReady();
  if (!ready.ok) return ready;
  const proposeGate = denyIfProposeOnly(access, "vault_set_confidence");
  if (!proposeGate.ok) return proposeGate;
  const path = requireString(args, "path", "vault_set_confidence");
  if (!path.ok) return path;
  const agent = requireString(args, "agent", "vault_set_confidence");
  if (!agent.ok) return agent;
  const runId = readRunId(args, "vault_set_confidence");
  if (!runId.ok) return runId;
  const reason = requireString(args, "reason", "vault_set_confidence");
  if (!reason.ok) return reason;
  const confidence = requireString(args, "confidence", "vault_set_confidence");
  if (!confidence.ok) return confidence;
  if (!(CONFIDENCES as readonly string[]).includes(confidence.value)) {
    return err(
      new Error(`vault_set_confidence: 'confidence' must be one of: ${CONFIDENCES.join(", ")}`),
    );
  }
  const baseVersion = readBaseVersion(args, "vault_set_confidence");
  if (!baseVersion.ok) return baseVersion;

  // Read-modify-write over the loaded frontmatter — see
  // retryOnStaleIfDefaulted above. An explicit base_version passes straight
  // through (one attempt, loud stale rejection); an omitted one defaults to
  // the load-time contentHash and gets one transparent retry, so a concurrent
  // vault_assert's positions array is never silently erased by a clean
  // confidence-set commit.
  const physicalGate = requireWriteAccess(access, targetCollection(vaultRoot, path.value));
  if (!physicalGate.ok) return physicalGate;

  const attemptSetConfidence = async (): Promise<Result<WriteResult, Error>> => {
    const target = await loadTargetDocument(vaultRoot, path.value, "vault_set_confidence");
    if (!target.ok) return target;

    const oldFrontmatter = target.value.parsed.frontmatter;
    const rbac = requireWriteAccess(access, collectionOf(target.value.relPath, oldFrontmatter));
    if (!rbac.ok) return rbac;

    // No-op guard: a confidence already at the target would churn a commit for
    // no change. Surface it as an error so a redundant staged confidence-up
    // does not silently no-op (and a caller learns the value was already
    // set). Compare against the *raw* on-disk value, not the validated
    // frontmatter — the validator defaults a missing confidence to "low", so
    // comparing the validated value would wrongly reject set_confidence(…,
    // "low") on a doc that never declared one and never write the field (the
    // trap vault_promote dodges the same way, via parsed.value.raw.confidence).
    const rawConfidence = target.value.parsed.raw.confidence;
    const currentConfidence =
      typeof rawConfidence === "string" &&
      (CONFIDENCES as readonly string[]).includes(rawConfidence)
        ? rawConfidence
        : undefined;
    if (currentConfidence === confidence.value) {
      return err(
        new Error(
          `vault_set_confidence: ${path.value} confidence is already '${confidence.value}'`,
        ),
      );
    }

    return performFrontmatterWrite({
      vaultRoot,
      target: target.value,
      agent: agent.value,
      tool: "vault_set_confidence",
      action: "confidence-set",
      newFrontmatter: {
        ...oldFrontmatter,
        confidence: confidence.value as Frontmatter["confidence"],
        updated: todayISO(),
        updated_by: agent.value,
      },
      commitMessage:
        `vault_set_confidence: ${path.value} ${oldFrontmatter.confidence}→${confidence.value} ` +
        `by ${agent.value} — ${reason.value}`,
      baseVersion: baseVersion.value ?? target.value.contentHash,
      access,
      ...(runId.value !== undefined ? { runId: runId.value } : {}),
    });
  };

  return retryOnStaleIfDefaulted(baseVersion.value, attemptSetConfidence);
}

// ---------------------------------------------------------------------------
// vault_set_tier (#141)
// ---------------------------------------------------------------------------

// Changes only a document's write-protection tier, leaving body and status
// untouched. This is the escape hatch for the tier guards — a separate,
// reason-carrying, provenance-logged act rather than an inline force flag on
// the destructive call. Moving a doc AWAY from `manual` requires a human:*
// identity (otherwise demote-then-write would bypass the consent boundary);
// moving away from `source` is open to any identity — deliberate demotions
// are allowed, and vault_lint surfaces them for review.
export async function vaultSetTier(
  vaultRoot: string,
  args: Record<string, unknown>,
  access?: AccessContext,
): Promise<Result<WriteResult, Error>> {
  const ready = requireIndexReady();
  if (!ready.ok) return ready;
  const proposeGate = denyIfProposeOnly(access, "vault_set_tier");
  if (!proposeGate.ok) return proposeGate;
  const path = requireString(args, "path", "vault_set_tier");
  if (!path.ok) return path;
  const agent = requireString(args, "agent", "vault_set_tier");
  if (!agent.ok) return agent;
  const runId = readRunId(args, "vault_set_tier");
  if (!runId.ok) return runId;
  const reason = requireString(args, "reason", "vault_set_tier");
  if (!reason.ok) return reason;
  const tier = requireString(args, "tier", "vault_set_tier");
  if (!tier.ok) return tier;
  if (!(TIERS as readonly string[]).includes(tier.value)) {
    return err(new Error(`vault_set_tier: 'tier' must be one of: ${TIERS.join(", ")}`));
  }
  const newTier = tier.value as Tier;
  const baseVersion = readBaseVersion(args, "vault_set_tier");
  if (!baseVersion.ok) return baseVersion;

  // Read-modify-write over the loaded frontmatter — see
  // retryOnStaleIfDefaulted above. An explicit base_version passes straight
  // through (one attempt, loud stale rejection); an omitted one defaults to
  // the load-time contentHash and gets one transparent retry, so a concurrent
  // vault_assert's positions array is never silently erased by a clean
  // tier-set commit.
  const physicalGate = requireWriteAccess(access, targetCollection(vaultRoot, path.value));
  if (!physicalGate.ok) return physicalGate;

  const attemptSetTier = async (): Promise<Result<WriteResult, Error>> => {
    const target = await loadTargetDocument(vaultRoot, path.value, "vault_set_tier");
    if (!target.ok) return target;

    const oldFrontmatter = target.value.parsed.frontmatter;
    const rbac = requireWriteAccess(access, collectionOf(target.value.relPath, oldFrontmatter));
    if (!rbac.ok) return rbac;

    // The manual consent boundary: only a human identity may lift `manual`.
    if (
      oldFrontmatter.tier === "manual" &&
      newTier !== "manual" &&
      !agent.value.startsWith("human:")
    ) {
      return err(
        new Error(
          `vault_set_tier: ${path.value} is tier 'manual' — moving it away from ` +
            `'manual' requires a human:* identity (got '${agent.value}').`,
        ),
      );
    }

    // No-op guard, same shape as vault_set_confidence: compare against the
    // raw on-disk value so an invalid raw tier (validated down to null) can
    // still be set to any member.
    const rawTier = target.value.parsed.raw.tier;
    const currentTier =
      typeof rawTier === "string" && (TIERS as readonly string[]).includes(rawTier)
        ? rawTier
        : undefined;
    if (currentTier === newTier) {
      return err(new Error(`vault_set_tier: ${path.value} tier is already '${newTier}'`));
    }

    return performFrontmatterWrite({
      vaultRoot,
      target: target.value,
      agent: agent.value,
      tool: "vault_set_tier",
      action: "tier-set",
      newFrontmatter: {
        ...oldFrontmatter,
        tier: newTier,
        updated: todayISO(),
        updated_by: agent.value,
      },
      commitMessage:
        `vault_set_tier: ${path.value} ${oldFrontmatter.tier ?? "unset"}→${newTier} ` +
        `by ${agent.value} — ${reason.value}`,
      baseVersion: baseVersion.value ?? target.value.contentHash,
      access,
      ...(runId.value !== undefined ? { runId: runId.value } : {}),
    });
  };

  return retryOnStaleIfDefaulted(baseVersion.value, attemptSetTier);
}

// ---------------------------------------------------------------------------
// vault_supersede (§11.4)
// ---------------------------------------------------------------------------

// Marks a document explicitly superseded by a named successor. Distinct from
// vault_deprecate: deprecate sets status="deprecated" with an *optional*
// successor; supersede sets status="superseded" and *requires* a successor that
// must already exist. Permissive on source status in v1 (last-write-wins).
export async function vaultSupersede(
  vaultRoot: string,
  args: Record<string, unknown>,
  access?: AccessContext,
): Promise<Result<WriteResult, Error>> {
  const ready = requireIndexReady();
  if (!ready.ok) return ready;
  const proposeGate = denyIfProposeOnly(access, "vault_supersede");
  if (!proposeGate.ok) return proposeGate;
  const oldPath = requireString(args, "old_path", "vault_supersede");
  if (!oldPath.ok) return oldPath;
  const newPath = requireString(args, "new_path", "vault_supersede");
  if (!newPath.ok) return newPath;
  const agent = requireString(args, "agent", "vault_supersede");
  if (!agent.ok) return agent;
  const runId = readRunId(args, "vault_supersede");
  if (!runId.ok) return runId;
  const baseVersion = readBaseVersion(args, "vault_supersede");
  if (!baseVersion.ok) return baseVersion;
  const boundary = readBoundary(args, "vault_supersede");
  if (!boundary.ok) return boundary;

  let reason: string | undefined;
  if (args.reason !== undefined && args.reason !== null) {
    if (typeof args.reason !== "string") {
      return err(new Error("vault_supersede: 'reason' must be a string"));
    }
    const trimmed = args.reason.trim();
    if (trimmed.length > 0) reason = trimmed;
  }

  if (oldPath.value === newPath.value) {
    return err(new Error("vault_supersede: a document cannot supersede itself"));
  }

  const physicalGate = requireWriteAccess(access, targetCollection(vaultRoot, oldPath.value));
  if (!physicalGate.ok) return physicalGate;

  const resolvedOld = resolveVaultPath(vaultRoot, oldPath.value);
  if (!resolvedOld.ok) return resolvedOld;
  const resolvedNew = resolveVaultPath(vaultRoot, newPath.value);
  if (!resolvedNew.ok) return resolvedNew;

  const existing = await readFile(resolvedOld.value.absPath);
  if (!existing.ok) {
    return err(new Error(`vault_supersede: document not found: ${oldPath.value}`));
  }
  // The successor must be a real document — superseded_by must never dangle.
  const successor = await readFile(resolvedNew.value.absPath);
  if (!successor.ok) {
    return err(new Error(`vault_supersede: successor not found: ${newPath.value}`));
  }
  const parsed = parseDocument(existing.value);
  if (!parsed.ok) return parsed;

  const config = loadConfig(vaultRoot);
  if (!config.ok) return config;
  // The old document's write refuses in performWrite; the successor is only
  // pointed at, and superseded_by must not name a non-document.
  const successorIgnored = refuseIgnoredPath(resolvedNew.value.relPath, config.value.ignore);
  if (!successorIgnored.ok) return successorIgnored;

  const oldFrontmatter = parsed.value.frontmatter;
  const rbac = requireWriteAccess(access, collectionOf(resolvedOld.value.relPath, oldFrontmatter));
  if (!rbac.ok) return rbac;
  const retireGate = requireCanonicalAuthority(
    access,
    oldFrontmatter.status,
    "superseded",
    "vault_supersede",
  );
  if (!retireGate.ok) return retireGate;

  // Valid-time handoff, opt-in. Predecessor only — see the boundary helpers.
  let validUntil: string | null = null;
  if (boundary.value !== null) {
    const closing = closingUntil(oldFrontmatter, boundary.value, "vault_supersede", oldPath.value);
    if (!closing.ok) return closing;
    validUntil = closing.value;
  }

  const loop = await refuseSupersedeLoop(
    vaultRoot,
    [[resolvedOld.value.relPath, resolvedNew.value.relPath]],
    `vault_supersede: refused: ${oldPath.value} is already on the superseded_by chain of ` +
      `${newPath.value}, so this would close a loop. Nothing was written.`,
    access,
  );
  if (!loop.ok) return loop;

  const written = await performFrontmatterWrite({
    vaultRoot,
    // Canonical relPath keys the lock/provenance/commit (#127/#128).
    target: {
      relPath: resolvedOld.value.relPath,
      absPath: resolvedOld.value.absPath,
      parsed: parsed.value,
      config: config.value,
      contentHash: sha256Hex(existing.value),
    },
    agent: agent.value,
    tool: "vault_supersede",
    action: "supersede",
    newFrontmatter: {
      ...oldFrontmatter,
      status: "superseded",
      superseded_by: newPath.value,
      ...(validUntil !== null ? { valid_until: validUntil } : {}),
      updated: todayISO(),
      updated_by: agent.value,
    },
    commitMessage:
      `vault_supersede: ${oldPath.value} superseded by ${newPath.value} ` +
      `by ${agent.value}${reason ? ` — ${reason}` : ""}`,
    baseVersion: baseVersion.value,
    access,
    ...(runId.value !== undefined ? { runId: runId.value } : {}),
  });
  if (!written.ok) return written;
  // Build the downstream dependents advisory (best-effort, never fails the write).
  const dependents = await buildDependentsAdvisory(vaultRoot, oldPath.value, access);
  const successorWarning = retiredSuccessorWarning(
    vaultRoot,
    resolvedNew.value.relPath,
    successor.value,
    access,
  );
  return ok({
    ...written.value,
    ...(boundary.value !== null ? { hint: boundaryHint(newPath.value, boundary.value) } : {}),
    dependents,
    ...(successorWarning !== null ? { successor_warning: successorWarning } : {}),
  });
}

// Advisory for a successor that is itself retired. Silent when the caller
// cannot read the successor: its status is that document's content.
function retiredSuccessorWarning(
  vaultRoot: string,
  successorPath: string,
  successorText: string,
  access?: AccessContext,
): string | null {
  const parsed = parseDocument(successorText);
  if (!parsed.ok) return null;
  const { status } = parsed.value.frontmatter;
  if (status !== "superseded" && status !== "deprecated") return null;
  if (access) {
    const db = openIndexForAccessOrNull(vaultRoot);
    try {
      if (!sourceReadable(db, access, successorPath)) return null;
    } finally {
      db?.close();
    }
  }
  return (
    `Successor ${successorPath} is itself ${status}, so the chain does not end there. ` +
    `Point at the current entry, or check vault_lint's supersedeChains.`
  );
}

// ---------------------------------------------------------------------------
// vault_unsupersede (#640)
// ---------------------------------------------------------------------------

// Reverses a supersession: clears superseded_by and returns the document to
// draft, recorded as its own provenance action with a mandatory reason. Always
// draft because the prior status is not stored on the document and the
// provenance log is advisory; returning to canonical is a separate vault_promote
// with that tool's preconditions. It rewires which document readers treat as
// current, so it carries the promote grant, and propose-only roles go through
// a staged `unsupersede`. The successor is never touched.
export async function vaultUnsupersede(
  vaultRoot: string,
  args: Record<string, unknown>,
  access?: AccessContext,
): Promise<Result<WriteResult, Error>> {
  const ready = requireIndexReady();
  if (!ready.ok) return ready;
  const proposeGate = denyIfProposeOnly(access, "vault_unsupersede");
  if (!proposeGate.ok) return proposeGate;
  const path = requireString(args, "path", "vault_unsupersede");
  if (!path.ok) return path;
  const agent = requireString(args, "agent", "vault_unsupersede");
  if (!agent.ok) return agent;
  const reason = requireString(args, "reason", "vault_unsupersede");
  if (!reason.ok) return reason;
  const runId = readRunId(args, "vault_unsupersede");
  if (!runId.ok) return runId;
  const baseVersion = readBaseVersion(args, "vault_unsupersede");
  if (!baseVersion.ok) return baseVersion;

  if (access && !canPromote(access.role)) {
    return err(new Error(`access denied: role '${access.roleName}' cannot reverse a supersede`));
  }
  const physicalGate = requireWriteAccess(access, targetCollection(vaultRoot, path.value));
  if (!physicalGate.ok) return physicalGate;

  // Read-modify-write over the loaded frontmatter — see
  // retryOnStaleIfDefaulted above.
  const attemptUnsupersede = async (): Promise<Result<WriteResult, Error>> => {
    const target = await loadTargetDocument(vaultRoot, path.value, "vault_unsupersede");
    if (!target.ok) return target;

    const oldFrontmatter = target.value.parsed.frontmatter;
    const rbac = requireWriteAccess(access, collectionOf(target.value.relPath, oldFrontmatter));
    if (!rbac.ok) return rbac;

    if (oldFrontmatter.status !== "superseded") {
      return err(
        new Error(
          `vault_unsupersede: only superseded documents can be reversed ` +
            `(${path.value} is '${oldFrontmatter.status}')`,
        ),
      );
    }

    const written = await performFrontmatterWrite({
      vaultRoot,
      target: target.value,
      agent: agent.value,
      tool: "vault_unsupersede",
      action: "unsupersede",
      newFrontmatter: {
        ...oldFrontmatter,
        status: "draft",
        superseded_by: null,
        updated: todayISO(),
        updated_by: agent.value,
      },
      commitMessage:
        `vault_unsupersede: ${path.value} superseded→draft by ${agent.value} — ` +
        `${reason.value}` +
        (oldFrontmatter.superseded_by
          ? ` (was superseded by ${oldFrontmatter.superseded_by})`
          : ""),
      baseVersion: baseVersion.value ?? target.value.contentHash,
      access,
      reason: reason.value,
      ...(runId.value !== undefined ? { runId: runId.value } : {}),
    });
    if (!written.ok) return written;
    // A reversed supersession does not prove the validity end wrong, and an
    // authored window is never rewritten by a convenience path.
    const validUntil = oldFrontmatter.valid_until ?? null;
    if (validUntil === null) return written;
    return ok({
      ...written.value,
      hint:
        `valid_until ${validUntil} was left in place. If closing the window was part of ` +
        "the mistake, clear it with vault_patch (frontmatter: { valid_until: null }).",
    });
  };

  const written = await retryOnStaleIfDefaulted(baseVersion.value, attemptUnsupersede);
  if (!written.ok) return written;
  // Build the downstream dependents advisory (best-effort, never fails the write).
  const dependents = await buildDependentsAdvisory(vaultRoot, written.value.path, access);
  return ok({ ...written.value, dependents });
}

// ---------------------------------------------------------------------------
// vault_merge (§11.4)
// ---------------------------------------------------------------------------

// One source doc being written or mutated as part of a merge, prepared before
// any file I/O so all three writes can land under a single commit.
interface MergeWrite {
  relPath: string;
  absPath: string;
  fileText: string;
  newFrontmatter: Frontmatter;
  oldFrontmatter: Frontmatter | null;
  action: WriteResult["action"];
}

interface MergeSnapshot {
  absPath: string;
  contentHash: string | null;
}

const interruptedMerge = Symbol("interruptedMerge");
export function isInterruptedMerge(error: Error): boolean {
  return interruptedMerge in error;
}

// Combines two source documents into a target and supersedes both sources to
// point at it. Mechanical, not generative: the merged body is supplied by the
// caller (a human at ratification, or the loop) — vault_merge never synthesizes
// prose (that would be an LLM call; the write layer is LLM-free).
//
// Unlike the single-file write tools this touches up to three files, so it does
// not use performWrite. It mirrors the backfill apply pattern: write each file,
// index each, then one git commit for the whole set (src/backfill/apply.ts). A
// source that *is* the target is written once (with the merged body), not also
// superseded. base_version optimistic concurrency is not offered for merge.
export async function vaultMerge(
  vaultRoot: string,
  args: Record<string, unknown>,
  access?: AccessContext,
  // Internal ratification hook. Never populated from tool arguments.
  beforeWrite?: (versions: MergeVersion[]) => Promise<Result<void>>,
): Promise<Result<WriteResult, Error>> {
  const ready = requireIndexReady();
  if (!ready.ok) return ready;
  const proposeGate = denyIfProposeOnly(access, "vault_merge");
  if (!proposeGate.ok) return proposeGate;
  const pathA = requireString(args, "path_a", "vault_merge");
  if (!pathA.ok) return pathA;
  const pathB = requireString(args, "path_b", "vault_merge");
  if (!pathB.ok) return pathB;
  const targetPath = requireString(args, "target_path", "vault_merge");
  if (!targetPath.ok) return targetPath;
  const agent = requireString(args, "agent", "vault_merge");
  if (!agent.ok) return agent;
  // Cross-vault leak gate (U3, FIX 1): mirrors vault_write's run_id parsing —
  // vault_merge writes directly (three files, one commit) rather than going
  // through performWrite, so it must thread run_id and run the same gate
  // check itself. Without this, vault_merge was an ungated shared-write path:
  // a caller-supplied body could land verbatim in a shared/refuse vault with
  // no leak check at all.
  const runId = readRunId(args, "vault_merge");
  if (!runId.ok) return runId;
  const boundary = readBoundary(args, "vault_merge");
  if (!boundary.ok) return boundary;
  const body = args.body;
  if (typeof body !== "string" || body.trim().length === 0) {
    return err(new Error("vault_merge requires a non-empty string 'body' argument"));
  }
  if (args.frontmatter !== undefined && args.frontmatter !== null) {
    if (typeof args.frontmatter !== "object") {
      return err(new Error("vault_merge: 'frontmatter' must be an object"));
    }
  }
  const frontmatterOverrides =
    args.frontmatter && typeof args.frontmatter === "object"
      ? (args.frontmatter as Record<string, unknown>)
      : {};

  // Resolve all three paths up front and run every identity check against the
  // CANONICAL relPath, never the raw caller strings: `pricing/a.md`,
  // `./pricing/a.md`, and a symlink alias all name the same file but differ as
  // strings (and as absPaths, for a symlink), which would otherwise defeat the
  // path_a≠path_b guard and the source-is-target skip below (writing one file
  // twice in a single commit and superseding it against itself).
  // Check all physical collections before opening the sources. A declared
  // collection cannot authorize a merge into another target directory.
  if (access) {
    for (const col of [
      targetCollection(vaultRoot, pathA.value),
      targetCollection(vaultRoot, pathB.value),
      targetCollection(vaultRoot, targetPath.value),
    ]) {
      const physicalGate = requireWriteAccess(access, col);
      if (!physicalGate.ok) return physicalGate;
    }
  }

  const resolvedA = resolveVaultPath(vaultRoot, pathA.value);
  if (!resolvedA.ok) return resolvedA;
  const resolvedB = resolveVaultPath(vaultRoot, pathB.value);
  if (!resolvedB.ok) return resolvedB;
  const resolvedTarget = resolveVaultPath(vaultRoot, targetPath.value);
  if (!resolvedTarget.ok) return resolvedTarget;

  if (resolvedA.value.relPath === resolvedB.value.relPath) {
    return err(new Error("vault_merge: path_a and path_b must differ"));
  }

  const existingA = await readFile(resolvedA.value.absPath);
  if (!existingA.ok) return err(new Error(`vault_merge: document not found: ${pathA.value}`));
  const existingB = await readFile(resolvedB.value.absPath);
  if (!existingB.ok) return err(new Error(`vault_merge: document not found: ${pathB.value}`));
  const parsedA = parseDocument(existingA.value);
  if (!parsedA.ok) return parsedA;
  const parsedB = parseDocument(existingB.value);
  if (!parsedB.ok) return parsedB;

  const config = loadConfig(vaultRoot);
  if (!config.ok) return config;
  const extensions = config.value.schemaExtensions;

  // Merge does not go through performWrite, so its gate is applied here.
  for (const resolved of [resolvedA, resolvedB, resolvedTarget]) {
    const ignored = refuseIgnoredPath(resolved.value.relPath, config.value.ignore);
    if (!ignored.ok) return ignored;
  }

  // Also check each source's on-disk collection using its canonical path.
  if (access) {
    const collections = [
      collectionOf(resolvedA.value.relPath, parsedA.value.frontmatter),
      collectionOf(resolvedB.value.relPath, parsedB.value.frontmatter),
    ];
    for (const collection of collections) {
      const gate = requireWriteAccess(access, collection);
      if (!gate.ok) return gate;
    }
  }

  // Target frontmatter: inherit path_a's raw frontmatter, apply caller
  // overrides, stamp provenance/updated/updated_by. If the target file already
  // exists, preserve its `created` (the vault_write update idiom); otherwise
  // inherit path_a's. The supplied body replaces whatever was there.
  const existingTarget = await readFile(resolvedTarget.value.absPath);
  let targetOldFrontmatter: Frontmatter | null = null;
  let targetOldContent = "";
  let targetCreated = parsedA.value.frontmatter.created;
  if (existingTarget.ok) {
    const parsedTarget = parseDocument(existingTarget.value);
    if (parsedTarget.ok) {
      targetOldFrontmatter = parsedTarget.value.frontmatter;
      targetOldContent = parsedTarget.value.content;
      targetCreated = parsedTarget.value.frontmatter.created;
    }
  }

  // The merge payload below is composed from these exact bytes. File locks
  // prevent overlap only after they are acquired; they do not detect a writer
  // that lands after these reads and releases its lock before this merge takes
  // its own locks. Preserve one snapshot per canonical path so the locked
  // section can reject that non-overlapping stale-read race before any write.
  // First snapshot wins: when the target aliases path_a, target's later read
  // must not replace the earlier source snapshot that targetRaw is based on.
  const mergeSnapshots = new Map<string, MergeSnapshot>();
  mergeSnapshots.set(resolvedA.value.relPath, {
    absPath: resolvedA.value.absPath,
    contentHash: sha256Hex(existingA.value),
  });
  mergeSnapshots.set(resolvedB.value.relPath, {
    absPath: resolvedB.value.absPath,
    contentHash: sha256Hex(existingB.value),
  });
  if (!mergeSnapshots.has(resolvedTarget.value.relPath)) {
    mergeSnapshots.set(resolvedTarget.value.relPath, {
      absPath: resolvedTarget.value.absPath,
      contentHash: existingTarget.ok ? sha256Hex(existingTarget.value) : null,
    });
  }

  // Tier guard (#141): the merged body wholly replaces the target's. path_a
  // and path_b only receive a frontmatter-level supersede, so their tiers
  // don't gate the merge.
  if (targetOldFrontmatter) {
    const guard = checkTierGuard({
      tool: "vault_merge",
      path: targetPath.value,
      tier: targetOldFrontmatter.tier,
      oldBody: targetOldContent,
      newBody: body,
      agent: agent.value,
    });
    if (!guard.ok) return guard;
  }
  const targetRaw: Record<string, unknown> = {
    ...parsedA.value.raw,
    provenance: "synthesized",
    ...frontmatterOverrides,
    created: targetCreated,
    updated: todayISO(),
    updated_by: agent.value,
  };

  // A canonical result needs the promote grant when the target was not already
  // canonical — whether the status comes from an override or is inherited from
  // path_a into a new target. Merging into an already-canonical target is
  // allowed, matching vault_write: a writer may already edit canonical content.
  // The same gate refuses a result that moves a canonical target OUT of
  // canonical; superseded sources are gated in the write-set loop below.
  const canonicalGate = requireCanonicalAuthority(
    access,
    targetOldFrontmatter?.status ?? null,
    targetRaw.status,
    "vault_merge",
  );
  if (!canonicalGate.ok) return canonicalGate;

  // Reader parentage fusion (6mf.1). targetRaw inherits path_a's raw, so it
  // currently carries ONLY path_a's `readers` set and path_a's scalar reader_*
  // fields — a false single-parent claim that silently drops path_b's reader.
  // Fuse instead: the merged `readers` is the DEDUPED UNION of both sources'
  // sets (A's entries first, then B's new ones — order-stable). Entries are
  // already-encoded opaque strings (reader-fingerprint.ts#encodeReader); we
  // union the strings, we never re-encode. Then:
  //   - union has exactly ONE distinct reader ⇒ keep path_a's scalar reader_*
  //     fields (already inherited into targetRaw — nothing to do).
  //   - union has MORE THAN ONE ⇒ the merged belief must not claim single
  //     parentage: DROP every scalar reader_* from targetRaw and keep only the
  //     unioned `readers` set as the authoritative parentage. Dropping = delete
  //     the key from targetRaw; since serializeDocument reads reader_* only from
  //     this raw record, omission here removes them from the written frontmatter.
  //   - neither source has a `readers` set (legacy) ⇒ no `readers` key at all,
  //     no scalar changes, no empty-array placeholder.
  // This block only touches reader provenance — RBAC, body, and the superseded
  // source writes below are untouched.
  const readersA = Array.isArray(parsedA.value.raw.readers)
    ? (parsedA.value.raw.readers as unknown[]).filter((r): r is string => typeof r === "string")
    : [];
  const readersB = Array.isArray(parsedB.value.raw.readers)
    ? (parsedB.value.raw.readers as unknown[]).filter((r): r is string => typeof r === "string")
    : [];
  const unionReaders: string[] = [];
  for (const r of [...readersA, ...readersB]) {
    if (!unionReaders.includes(r)) unionReaders.push(r);
  }
  const READER_SCALAR_FIELDS = [
    "reader_model",
    "reader_served_model",
    "reader_temperature",
    "reader_via_retry",
    "reader_prompt_version",
    "reader_chunk_window",
    "reader_input_cap",
  ];
  if (unionReaders.length === 0) {
    // Legacy on both sides: carry no parentage set (avoid an empty placeholder).
    delete targetRaw.readers;
  } else {
    targetRaw.readers = unionReaders;
    if (unionReaders.length > 1) {
      // Mixed parentage: drop every single-parent scalar claim.
      for (const field of READER_SCALAR_FIELDS) delete targetRaw[field];
    }
  }

  // reader_lineage fusion (6mf.4 R4). Mirror the readers fusion above:
  // union A's lineage entries then B's not-already-present (dedup key =
  // (op, reader) — same as the Task 2 land-time union). Neither source having
  // a lineage ⇒ no key at all (avoids an empty-array placeholder).
  const lineageA = Array.isArray(parsedA.value.raw.reader_lineage)
    ? (parsedA.value.raw.reader_lineage as unknown[]).filter(
        (e): e is string => typeof e === "string",
      )
    : [];
  const lineageB = Array.isArray(parsedB.value.raw.reader_lineage)
    ? (parsedB.value.raw.reader_lineage as unknown[]).filter(
        (e): e is string => typeof e === "string",
      )
    : [];
  if (lineageA.length > 0 || lineageB.length > 0) {
    targetRaw.reader_lineage = unionLineage(lineageA, lineageB);
    // Keep readers[] consistent with the fused lineage (invariant: readers[] ==
    // dedupe(reader-part of lineage)). Only overwrite if we actually have lineage.
    const lineageDerivedReaders = readersFromLineage(targetRaw.reader_lineage as string[]);
    if (lineageDerivedReaders.length > 0) {
      // Union any readers already in targetRaw that aren't in the lineage
      // (e.g., from the readers-only path above) to avoid narrowing the set.
      const combined = [...lineageDerivedReaders];
      for (const r of unionReaders) {
        if (!combined.includes(r)) combined.push(r);
      }
      targetRaw.readers = combined;
      if (combined.length > 1) {
        for (const field of READER_SCALAR_FIELDS) delete targetRaw[field];
      }
    }
  } else {
    delete targetRaw.reader_lineage;
  }

  const { frontmatter: targetFm, report: targetReport } = validateFrontmatter(
    targetRaw,
    extensions,
  );
  if (!targetReport.valid) {
    const summary = targetReport.issues.map((i) => `${i.field}: ${i.message}`).join("; ");
    return err(new Error(`vault_merge: target frontmatter is invalid: ${summary}`));
  }
  const stampedTarget: Frontmatter = {
    ...targetFm,
    created: targetCreated,
    updated: todayISO(),
    updated_by: agent.value,
  };

  // Build the write set. The target is always written. Each source that is NOT
  // the target is superseded to point at the target.
  const writes: MergeWrite[] = [];
  writes.push({
    // Canonical relPath keys the per-file lock, provenance, and commit path so
    // aliased spellings collapse to one lock (#127/#128).
    relPath: resolvedTarget.value.relPath,
    absPath: resolvedTarget.value.absPath,
    fileText: serializeDocument(
      stampedTarget,
      body,
      extensions,
      applyExtensionDefaults(targetRaw, extensions),
    ),
    newFrontmatter: stampedTarget,
    oldFrontmatter: targetOldFrontmatter,
    action: "merge",
  });
  for (const source of [
    {
      path: pathA.value,
      abs: resolvedA.value.absPath,
      rel: resolvedA.value.relPath,
      parsed: parsedA.value,
    },
    {
      path: pathB.value,
      abs: resolvedB.value.absPath,
      rel: resolvedB.value.relPath,
      parsed: parsedB.value,
    },
  ]) {
    // Compare canonical relPaths, not raw strings or absPaths: a source that
    // aliases the target — lexically (`./pricing/a.md`) OR via a symlink — is
    // the fold-into-A case: write it once with the merged body, never supersede
    // it. A symlink alias has a distinct absPath, so an absPath compare would
    // miss it and clobber the merged body with the superseded write (#127/#128).
    if (source.rel === resolvedTarget.value.relPath) continue;
    // Merging a canonical source away retires it (w3wy). Checked before any
    // file I/O, so a refusal leaves all three documents untouched.
    const retireGate = requireCanonicalAuthority(
      access,
      source.parsed.frontmatter.status,
      "superseded",
      "vault_merge",
    );
    if (!retireGate.ok) return retireGate;
    // Valid-time handoff on BOTH sources. A conflict on either one refuses the
    // whole merge: a merge is already all-or-nothing, and a partial validity
    // write would leave the vault in a state no single call could produce.
    let sourceUntil: string | null = null;
    if (boundary.value !== null) {
      const closing = closingUntil(
        source.parsed.frontmatter,
        boundary.value,
        "vault_merge",
        source.path,
      );
      if (!closing.ok) return closing;
      sourceUntil = closing.value;
    }
    const supersededFm: Frontmatter = {
      ...source.parsed.frontmatter,
      status: "superseded",
      superseded_by: targetPath.value,
      ...(sourceUntil !== null ? { valid_until: sourceUntil } : {}),
      updated: todayISO(),
      updated_by: agent.value,
    };
    writes.push({
      relPath: source.rel,
      absPath: source.abs,
      fileText: serializeDocument(
        supersededFm,
        source.parsed.content,
        extensions,
        source.parsed.raw,
      ),
      newFrontmatter: supersededFm,
      oldFrontmatter: source.parsed.frontmatter,
      action: "supersede",
    });
  }

  // The target inherits path_a's superseded_by, which can point back at a
  // source that is about to point at the target.
  const loop = await refuseSupersedeLoop(
    vaultRoot,
    writes.map((w) => [
      w.relPath,
      w.action === "supersede" ? resolvedTarget.value.relPath : w.newFrontmatter.superseded_by,
    ]),
    `vault_merge: refused: ${targetPath.value} would land on a superseded_by loop through ` +
      `its sources. Clear its inherited superseded_by with a frontmatter override. ` +
      `Nothing was written.`,
    access,
  );
  if (!loop.ok) return loop;

  // Shadow mode (spec §11.5): the full write set is assembled and validated —
  // the do() that WOULD have executed. Log one merge record whose blast seeds
  // every touched path, write nothing.
  if (config.value.shadowMode) {
    const recorded = await recordShadowAction(vaultRoot, {
      tool: "vault_merge",
      action: "merge",
      targetPath: targetPath.value,
      touchedPaths: [...new Set(writes.map((w) => w.relPath))],
      agent: agent.value,
      ...(access?.user ? { principal: access.user } : {}),
      frontmatterDiff: frontmatterDiff(targetOldFrontmatter, stampedTarget),
      commitMessage: `vault_merge: ${pathA.value} + ${pathB.value} → ${targetPath.value} by ${agent.value}`,
    });
    if (!recorded.ok) return recorded;
    return ok({
      path: targetPath.value,
      action: "merge",
      commit: null,
      committed: false,
      status: stampedTarget.status,
      updated: stampedTarget.updated,
      validation: targetReport,
      indexUpdated: false,
      shadow: true,
    });
  }

  // Acquire file locks on every distinct path, in a deterministic sorted order
  // (defensive against self-deadlock if two merges ever overlapped — the
  // one-process invariant makes that theoretical). Release all in finally.
  const lockDbResult = openLockDb(vaultRoot);
  if (!lockDbResult.ok) return lockDbResult;
  const lockDb = lockDbResult.value;
  const lockPaths = [...new Set(writes.map((w) => w.relPath))].sort();
  const held: string[] = [];
  // ONE minted holder for every path in this merge (S3-a): the same-holder
  // re-acquire rule means a merge whose deduped, sorted path set is
  // acquired under one holder cannot self-conflict. Never re-mint at the
  // release loop below.
  const holder = mintLeaseHolder(agent.value);
  let writeStarted = false;

  try {
    for (const relPath of lockPaths) {
      const lock = acquireLock(lockDb, relPath, holder);
      if (!lock.ok) return lock;
      held.push(relPath);
    }

    // Revalidate every input while holding the complete lock set. A null hash
    // records a target that did not exist when the merge was composed; if a
    // concurrent writer created it before these locks were acquired, that is
    // stale too. Compliant writers cannot change the files between this check
    // and the writes below because they must acquire one of the held locks.
    for (const [relPath, snapshot] of mergeSnapshots) {
      const current = await readFileIfPresent(snapshot.absPath);
      if (!current.ok) return current;
      const currentHash = current.value === null ? null : sha256Hex(current.value);
      if (currentHash !== snapshot.contentHash) {
        return err(
          new Error(
            `stale merge: ${relPath} changed after vault_merge read it; ` +
              "retry against the current documents",
          ),
        );
      }
    }

    // Cross-vault leak gate (U3, FIX 1): the same write-time refusal
    // performWrite runs, mirrored here because vault_merge writes directly.
    // Runs AFTER the stale-merge revalidation and BEFORE any writeFile call
    // below — the merge target's `body` is entirely caller-supplied, so an
    // ungated merge is exactly as dangerous as an ungated vault_write.
    const gate = await checkLeakGate({
      visibility: config.value.visibility,
      leakGate: config.value.leakGate,
      hasAccessContext: access !== undefined,
      runId: runId.value,
    });
    if (gate.outcome === "refuse") {
      await recordProvenance(vaultRoot, {
        tool: "vault_merge",
        file: targetPath.value,
        agent: agent.value,
        ...(access?.user ? { principal: access.user } : {}),
        ...(runId.value ? { run_id: runId.value } : {}),
        action: "rejected_leak",
        reason: gate.reason,
      });
      return err(new Error(`${LEAK_GATE_PREFIX} ${targetPath.value}: ${gate.reason}`));
    }

    // Under the complete lease set, bind this attempt to both the inputs and
    // the serialized outputs before even the first write can truncate a file.
    if (beforeWrite) {
      const versions: MergeVersion[] = [];
      for (const w of writes) {
        const input = mergeSnapshots.get(w.relPath);
        if (!input) return err(new Error("vault_merge: missing input snapshot"));
        versions.push({ path: w.relPath, before: input.contentHash, after: sha256Hex(w.fileText) });
      }
      const marked = await beforeWrite(versions);
      if (!marked.ok) return marked;
    }
    writeStarted = true;
    for (const w of writes) {
      await mkdir(dirname(w.absPath), { recursive: true });
      await writeFile(w.absPath, w.fileText, "utf-8");
    }

    let commitHash: string | null = null;
    let commitError: Error | null = null;
    if (config.value.autoCommit) {
      const identity = commitIdentity(agent.value, access?.user);
      const committed = await commit(
        vaultRoot,
        writes.map((w) => w.relPath),
        `vault_merge: ${pathA.value} + ${pathB.value} → ${targetPath.value} by ${agent.value}` +
          identity.trailer,
        identity.author,
        { gitDir: config.value.gitDir },
      );
      if (committed.ok) commitHash = committed.value.hash;
      // Same discipline as performWrite: all three files are durable on
      // disk, so a commit failure must not skip their index rows and
      // provenance entries — record them flagged uncommitted, error after.
      else commitError = committed.error;
    }

    // Index each written doc and log provenance per file. Both are best-effort
    // (the index is a rebuildable cache; the log is advisory) so a failure here
    // does not unwind the durable commit. noteSelfWrite runs here, after the
    // index lands, so the fs.watch reactive indexer drops the redundant change
    // event for our own write (mirrors performWrite's ordering).
    let allIndexed = true;
    for (const w of writes) {
      const indexed = await indexDocument(vaultRoot, w.relPath);
      if (!indexed.ok) allIndexed = false;
      noteSelfWrite(w.absPath);
      await recordProvenance(vaultRoot, {
        tool: "vault_merge",
        file: w.relPath,
        agent: agent.value,
        ...(access?.user ? { principal: access.user } : {}),
        action: w.action,
        // The merge target gets a new body; the superseded sources only get
        // frontmatter stamps.
        body_changed: w.action === "merge",
        frontmatter_diff: frontmatterDiff(w.oldFrontmatter, w.newFrontmatter),
        ...(commitError ? { reason: `commit failed: ${commitError.message}` } : {}),
      });
    }

    if (commitError) {
      return err(
        uncommittedWrite(
          `vault_merge: ${writes.length} files were written and indexed`,
          commitError,
        ),
      );
    }

    return ok({
      path: targetPath.value,
      action: "merge",
      commit: commitHash,
      committed: config.value.autoCommit,
      status: stampedTarget.status,
      updated: stampedTarget.updated,
      validation: targetReport,
      indexUpdated: allIndexed,
      ...(gate.outcome === "warn"
        ? {
            leak_warning:
              `this run read ${gate.count} private source(s) this session before ` +
              `merging into a shared vault (leak_gate.mode: "warn" — the write landed anyway)`,
          }
        : {}),
    });
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    const failure = new Error(`vault_merge failed: ${reason}`);
    if (writeStarted) {
      // A rejected writeFile can still leave an empty or truncated file.
      // Reopen only on positive evidence that every original is intact.
      for (const snapshot of mergeSnapshots.values()) {
        const current = await readFileIfPresent(snapshot.absPath);
        if (
          !current.ok ||
          (current.value === null ? null : sha256Hex(current.value)) !== snapshot.contentHash
        ) {
          return err(
            Object.assign(
              new Error(
                `${failure.message}. The merge may be incomplete. Inspect the target and both sources before retrying.`,
              ),
              { [interruptedMerge]: true },
            ),
          );
        }
      }
    }
    return err(failure);
  } finally {
    for (const relPath of held) releaseLock(lockDb, relPath, holder);
    lockDb.close();
  }
}

// ---------------------------------------------------------------------------
// MCP tool definitions
// ---------------------------------------------------------------------------

const agentProperty = {
  type: "string",
  description:
    "Acting identity, e.g. 'agent:claude-code' or 'human:mihir'. Recorded " +
    "as updated_by, the git author, and in the provenance log.",
};

// Appended to every write-tool description: shadow_mode (§11.5) makes the
// "auto-commits" claim conditionally false, and the description is the only
// surface a caller reads before invoking.
const shadowNote =
  " If the vault runs shadow_mode, the write is computed and logged to the " +
  "shadow store but NOT applied; the result carries shadow: true.";

// Appended to the description of every read-modify-write tool whose
// base_version defaults internally (patch, append, promote, deprecate,
// set_confidence, set_tier, unsupersede): unlike vault_write, an omitted base_version here
// is NOT last-write-wins — it defaults to the version this call itself read,
// and a race is retried once before failing loudly.
const staleRetryNote =
  " If base_version is omitted, a concurrent change is retried once " +
  "automatically before this fails loudly as stale; an explicitly supplied " +
  "base_version that is stale is rejected immediately, with no retry — " +
  "re-read and resubmit.";

const baseVersionProperty = {
  type: "string",
  description:
    "Optional optimistic-concurrency token: the 'version' that vault_read " +
    "returned for the document this write was composed against. The server " +
    "re-hashes the file inside the write lock; if it no longer matches, the " +
    "write is rejected as stale and nothing is changed. Omit for " +
    "last-write-wins behavior.",
};

// Shared by vault_supersede, vault_deprecate, and vault_merge — the three
// tools that create a superseded_by edge. vault_write deliberately has no
// equivalent: it is the raw authoring surface, and a write-time cross-check
// between superseded_by and the validity fields would make an optional field
// able to block a write. vault_lint's validityConflicts is the safety net for
// edges created that way.
const boundaryProperty = {
  type: "string",
  description:
    "Optional YYYY-MM-DD: the date the successor takes over — i.e. the first " +
    "day the PREDECESSOR's claim no longer held. Written verbatim to the " +
    "predecessor's valid_until, recording the valid-time handoff alongside " +
    "the supersession. This is about when the fact changed IN THE WORLD, not " +
    "when you are writing. Validity windows are half-open, so the successor's " +
    "valid_from is this same date — the two windows meet exactly and share no " +
    "day. The successor is NOT modified; the result carries a hint for setting " +
    "its valid_from in a separate call. Refuses rather than overwriting an " +
    "existing conflicting valid_until.",
};

const runIdProperty = {
  type: "string",
  description:
    "Optional trace/run identifier of the calling run. Recorded in the " +
    "provenance log so one run's writes correlate.",
};

// Built-in frontmatter properties, projected from the canonical TS constants
// in src/frontmatter/types.ts so the MCP input schema, the runtime validator,
// and the source-of-truth enums never drift. `additionalProperties: true`
// allows config-declared schema extensions (the index signature on
// `Frontmatter`) without listing them here.
const frontmatterProperty = {
  type: "object",
  description:
    "Document frontmatter. 'updated' and 'updated_by' are server-managed — " +
    "omit them; anything supplied is overwritten by the server stamp.",
  properties: {
    title: {
      type: "string",
      description: "Human-readable document title",
    },
    domain: {
      type: "string",
      enum: [...DOMAINS],
      description:
        "Whether this document accumulates knowledge over time " +
        "('accumulation') or is generated fresh from a snapshot ('generative')",
    },
    collection: {
      type: "string",
      description: "Vault collection name — must match a top-level directory in the vault",
    },
    status: {
      type: "string",
      enum: [...STATUSES],
      description: "Lifecycle state of the document",
    },
    confidence: {
      type: "string",
      enum: [...CONFIDENCES],
      description: "Author's calibrated confidence in the document's claims",
    },
    created: {
      type: "string",
      description: "ISO date the document was first created (YYYY-MM-DD)",
    },
    provenance: {
      type: "string",
      enum: [...PROVENANCES],
      description:
        "How the content originated: 'direct' (typed or pasted in by a human " +
        "or agent), 'synthesized' (composed by an agent from other sources), " +
        "or 'inferred' (derived from analysis, not stated outright anywhere)",
    },
    sources: {
      type: "array",
      items: { type: "string" },
      description: "URLs or vault paths the content draws on",
    },
    superseded_by: {
      type: ["string", "null"],
      description:
        "Vault path of a document that replaces this one (status=superseded), " +
        "or null if not superseded",
    },
    ttl_days: {
      type: ["number", "null"],
      description:
        "Number of days after which this document is considered stale and " +
        "should be reviewed. null = no TTL.",
    },
    series: {
      type: ["string", "null"],
      description:
        "Name of the run of dated snapshots this document belongs to (e.g. " +
        "weekly reviews). Staleness is judged on the newest member by `created`: " +
        "the TTL fires when no new snapshot has been written, not on each old one.",
    },
    valid_from: {
      type: ["string", "null"],
      description:
        "First date (YYYY-MM-DD) on which this document's claim was true IN " +
        "THE WORLD. This is valid time, NOT the date the document was written " +
        "or edited — do not copy it from 'created' or 'updated', which are " +
        "transaction time. Set it only when you actually know when the fact " +
        "started holding; null means unknown, which is never the same as " +
        "'always true'. Inclusive.",
    },
    valid_until: {
      type: ["string", "null"],
      description:
        "Last date (YYYY-MM-DD) on which this document's claim was true IN " +
        "THE WORLD, inclusive. null with a valid_from means open-ended — still " +
        "true as far as the vault knows — NOT 'unknown end'. Distinct from " +
        "ttl_days, which is a promise to re-review, not a claim about when a " +
        "fact stopped holding.",
    },
    tags: {
      type: "array",
      items: { type: "string" },
      description: "Free-form tags (lowercase, hyphenated, no spaces)",
    },
    questions_answered: {
      type: "array",
      items: { type: "string" },
      description: "Questions this document answers (mirrors ## Questions Answered)",
    },
    questions_raised: {
      type: "array",
      items: { type: "string" },
      description:
        "Open questions this document raises (mirrors ## Questions Raised). " +
        "Surfaced by vault_lint's `unanswered-questions` check.",
    },
    amends: {
      type: "array",
      items: { type: "string" },
      description:
        "Vault-relative paths of earlier documents this one amends or fulfils " +
        "without replacing them: use this instead of vault_supersede when the " +
        "earlier claim stays true as written. The earlier files are not touched; " +
        "search hits and vault_read on them show this document as `amendedBy`. " +
        "Set to null to clear.",
    },
    describes: {
      type: "array",
      items: { type: "string" },
      description:
        "Code bindings this document describes, in the form " +
        "`[<repo>:]<path>[::symbol][#L<start>[-<end>]][@<sha12>]`. " +
        "Shaless entries with a `#L` range are enriched with a working-tree " +
        "blob sha at write time (JIT pin minting, U2); the minting outcome is " +
        "reported in `pin_mint` on the result. The schema stays `string[]` — " +
        "no structural change; enrichment happens pre-validation.",
    },
  },
  required: ["title", "domain", "collection", "status", "confidence", "created", "provenance"],
  additionalProperties: true,
};

// --- output schemas (spec 2026-07-26, Decision 3) ---------------------------
//
// Every write tool's ok-value is a WriteResult, so the schema is built once
// and specialized per tool: `action` is a single-member enum on all but
// vault_write (which also stages), and only vault_write / vault_append carry
// the advisory and staging fields. `additionalProperties` is deliberately
// left open — the result is additive by design (#169's supersede_hint and
// #4's domain_warnings both arrived that way).

const validationReportProperty = {
  type: "object",
  description:
    "Frontmatter validation report for the document as written. Advisory on " +
    "the lifecycle tools (it reports the document as it was already on disk); " +
    "on vault_write / vault_merge an invalid report fails the write instead.",
  properties: {
    valid: { type: "boolean", description: "True when no validation issues were found" },
    issues: {
      type: "array",
      description: "Every problem found, in discovery order",
      items: {
        type: "object",
        properties: {
          field: { type: "string", description: "Frontmatter field the issue concerns" },
          message: { type: "string", description: "What is wrong with it" },
        },
        required: ["field", "message"],
      },
    },
  },
  required: ["valid", "issues"],
};

const shadowProperty = {
  type: "boolean",
  description:
    "Present and true only when the vault runs shadow_mode: the write was " +
    "computed and logged to the shadow store but NOTHING was applied — no " +
    "file, no commit, no index update, no provenance entry.",
};

const domainWarningsProperty = {
  type: "array",
  items: { type: "string" },
  description:
    "#4 advisory epistemic-boundary warnings: this accumulation-domain write " +
    "references generative-domain documents the caller can read. Absent when " +
    "there is nothing to warn about. The write has already landed.",
};

const amendsWarningsProperty = {
  type: "array",
  items: { type: "string" },
  description:
    "Advisory: `amends` entries that resolve to no document the caller can " +
    "read, or that name this document, so they will surface on nothing. Absent " +
    "when every target resolves. The write has already landed.",
};

const pinMintProperty = {
  type: "object",
  description:
    "JIT anchor-pin minting outcome (U2). Present only when at least one " +
    "`describes` entry had a shaless `#L<start>-<end>` tail that was a " +
    "candidate for minting. Absent (null-when-silent) when no entries were " +
    "mintable. The write always lands regardless of mint errors.",
  properties: {
    minted: {
      type: "array",
      items: {
        type: "object",
        properties: {
          entry: { type: "string", description: "Original (input) entry string" },
          pinned: { type: "string", description: "Rewritten entry with @sha12 pin" },
          committed: {
            type: "boolean",
            description: "True when the blob is reachable in the odb (was committed)",
          },
        },
        required: ["entry", "pinned", "committed"],
      },
      description: "Entries successfully enriched with a blob-sha pin",
    },
    unresolved: {
      type: "array",
      items: {
        type: "object",
        properties: {
          entry: { type: "string", description: "Original (input) entry string" },
          reason: { type: "string", description: "Why the entry could not be minted" },
        },
        required: ["entry", "reason"],
      },
      description: "Entries that could not be minted, with reasons",
    },
  },
  required: ["minted", "unresolved"],
};

// The staged-proposal fields of a write a propose-only role is coerced into.
const stagedResultProperties = {
  staged_id: {
    type: "string",
    description:
      "Staged-action id of the recorded proposal. Present only when " + "action is 'staged'.",
  },
  expires_at: {
    type: "string",
    description:
      "ISO timestamp after which the staged proposal expires unratified. " +
      "Present only when action is 'staged'.",
  },
  conflicts_with: {
    type: "array",
    items: { type: "string" },
    description:
      "Ids of other pending proposals contesting the same target. " +
      "Present only when action is 'staged'; empty when uncontested.",
  },
  tension_id: {
    type: ["string", "null"],
    description:
      "Id of the inter-proposal tension logged for the conflicting " +
      "proposals, or null when none was needed. Present only when " +
      "action is 'staged'.",
  },
  tension_error: {
    type: "string",
    description:
      "Why the conflict tension could not be written. The proposal is " +
      "still staged and conflicts_with still names the contenders.",
  },
};

// The shared WriteResult shape. `actions` and `statuses` are the closed
// vocabularies the specific tool can emit; `properties` adds the tool's own
// optional fields.
function writeResultSchema(opts: {
  description: string;
  actions: readonly string[];
  statuses?: readonly string[];
  properties?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    type: "object",
    description: opts.description,
    properties: {
      path: {
        type: "string",
        description: "Vault-relative path of the document the write targeted",
      },
      action: {
        type: "string",
        enum: [...opts.actions],
        description: "What the write did",
      },
      commit: {
        type: ["string", "null"],
        description:
          "Short git commit hash when the write was auto-committed; null when " +
          "the vault runs auto_commit: false, or when nothing was applied " +
          "(shadow mode, or a staged proposal).",
      },
      committed: {
        type: "boolean",
        description: "Whether the write was auto-committed to git",
      },
      status: {
        type: "string",
        enum: [...(opts.statuses ?? STATUSES)],
        description: "The document's lifecycle status after the write",
      },
      updated: {
        type: "string",
        description: "The stamped 'updated' date (YYYY-MM-DD)",
      },
      validation: validationReportProperty,
      indexUpdated: {
        type: "boolean",
        description:
          "Whether the search index was refreshed. False does not undo the " +
          "write — the index is a rebuildable cache.",
      },
      shadow: shadowProperty,
      ...(opts.properties ?? {}),
    },
    required: [
      "path",
      "action",
      "commit",
      "committed",
      "status",
      "updated",
      "validation",
      "indexUpdated",
    ],
  };
}

export const writeTools: ToolDefinition[] = [
  {
    name: "vault_write",
    title: "Create or update a document",
    annotations: { destructiveHint: true },
    description:
      "Create a new vault document or overwrite an existing one. Supply the " +
      "full frontmatter and markdown body; the server stamps 'updated' and " +
      "'updated_by' (omit them — anything supplied is overwritten), preserves " +
      "'created' on updates, refreshes the search index, and auto-commits the " +
      "change to git. If the caller's role is propose-only, nothing is " +
      "written: the payload lands as a staged 'write' proposal awaiting " +
      "vault_ratify, and the result carries action: 'staged' with the " +
      "proposal id (plus any competing pending proposals on the same target). " +
      "Overwriting an existing document returns an advisory supersede_hint — " +
      "when the write records a changed fact, vault_supersede preserves the " +
      "prior version and its lineage instead. An accumulation-domain write " +
      "that cites or links generative-domain docs returns advisory " +
      "domain_warnings naming them; the write still lands." +
      shadowNote,
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Vault-relative path of the markdown file to write",
        },
        body: { type: "string", description: "Markdown body (no frontmatter)" },
        frontmatter: frontmatterProperty,
        agent: agentProperty,
        base_version: baseVersionProperty,
        run_id: runIdProperty,
        reason: {
          type: "string",
          description:
            "Optional rationale. Used as the proposal rationale when a " +
            "propose-only role's write is staged for ratification.",
        },
      },
      required: ["path", "body", "frontmatter", "agent"],
      additionalProperties: false,
    },
    outputSchema: writeResultSchema({
      description:
        "The applied write ('create' or 'update'), or — for a propose-only " +
        "role — the staged proposal that was recorded instead ('staged', " +
        "nothing written).",
      actions: ["create", "update", "staged"],
      // "pending" is the staged-proposal status: no document status exists yet.
      statuses: [...STATUSES, "pending"],
      properties: {
        supersede_hint: {
          type: "string",
          description:
            "#169 advisory nudge, present only when this write overwrote an " +
            "existing document: vault_supersede preserves the prior version " +
            "and its lineage instead. The write has already landed.",
        },
        domain_warnings: domainWarningsProperty,
        amends_warnings: amendsWarningsProperty,
        pin_mint: pinMintProperty,
        ...stagedResultProperties,
      },
    }),
    handler: (vaultRoot, args, access) => vaultWrite(vaultRoot, args, access),
  },
  {
    name: "vault_patch",
    title: "Patch fields or text in a document",
    annotations: { destructiveHint: true },
    description:
      "Change named frontmatter fields and exact-match body spans in an existing " +
      "document without resending it. Same validation, hooks, tier guards, " +
      "provenance log, and auto-commit as vault_write; the server stamps " +
      "'updated' and 'updated_by'. Supply 'frontmatter', 'body_edits', or both. " +
      "A field set to null is deleted; 'readers' and 'reader_lineage' union with " +
      "the existing values as they do in vault_write. Lifecycle and protected " +
      "fields (status, superseded_by, tier, collection, positions, org_position, " +
      "contested, created, updated, updated_by) are refused with a pointer to " +
      "the tool that owns them. Requires read as well as write access. If the " +
      "caller's role is propose-only, nothing is written: the patch lands as a " +
      "staged 'write' proposal awaiting vault_ratify." +
      staleRetryNote +
      shadowNote,
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Vault-relative path of the existing document to patch",
        },
        frontmatter: {
          type: "object",
          description:
            "Fields to change, each replacing the whole field value; null deletes " +
            "the field. Fields not named are left as they are.",
          additionalProperties: true,
        },
        body_edits: {
          type: "array",
          maxItems: MAX_BODY_EDITS,
          description:
            "Exact-text replacements, applied in order to the running body, all " +
            "or nothing. Each 'old' must match exactly once, so include enough " +
            "surrounding text to be unique.",
          items: {
            type: "object",
            properties: {
              old: { type: "string", description: "Exact text to replace; must match once" },
              new: { type: "string", description: "Replacement text; empty deletes the span" },
            },
            required: ["old", "new"],
            additionalProperties: false,
          },
        },
        reason: {
          type: "string",
          description: "Why this change is being made (recorded in the commit and provenance)",
        },
        agent: agentProperty,
        base_version: baseVersionProperty,
        run_id: runIdProperty,
      },
      required: ["path", "reason", "agent"],
      additionalProperties: false,
    },
    outputSchema: writeResultSchema({
      description:
        "The applied patch, or — for a propose-only role — the staged proposal " +
        "that was recorded instead ('staged', nothing written).",
      actions: ["patch", "staged"],
      // "pending" is the staged-proposal status, as on vault_write.
      statuses: [...STATUSES, "pending"],
      properties: {
        supersede_hint: {
          type: "string",
          description:
            "#169 advisory nudge, present only when this patch changed the body: " +
            "vault_supersede preserves the prior version and its lineage " +
            "instead. The write has already landed.",
        },
        domain_warnings: domainWarningsProperty,
        pin_mint: pinMintProperty,
        ...stagedResultProperties,
      },
    }),
    handler: (vaultRoot, args, access) => vaultPatch(vaultRoot, args, access),
  },
  {
    name: "vault_append",
    title: "Append to a document",
    annotations: { destructiveHint: true },
    description:
      "Append a markdown section to an existing vault document. Frontmatter " +
      "is preserved; 'updated' and 'updated_by' are re-stamped. Auto-commits. " +
      "Appending links to generative-domain docs onto an accumulation-domain " +
      "doc returns advisory domain_warnings naming them; the append still " +
      "lands." +
      staleRetryNote +
      shadowNote,
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Vault-relative path of the document to append to",
        },
        section: {
          type: "string",
          description: "Markdown text to append to the document body",
        },
        agent: agentProperty,
        base_version: baseVersionProperty,
        run_id: runIdProperty,
      },
      required: ["path", "section", "agent"],
      additionalProperties: false,
    },
    outputSchema: writeResultSchema({
      description:
        "The applied append. The document's status is unchanged — an append " +
        "only touches the body and the 'updated' / 'updated_by' stamps.",
      actions: ["append"],
      properties: { domain_warnings: domainWarningsProperty },
    }),
    handler: (vaultRoot, args, access) => vaultAppend(vaultRoot, args, access),
  },
  {
    name: "vault_promote",
    title: "Promote draft to canonical",
    annotations: { destructiveHint: true },
    description:
      "Promote a draft document to canonical status. Refuses unless the " +
      "document is currently a draft, its frontmatter is complete, and a " +
      "confidence level has been explicitly set. Auto-commits." +
      staleRetryNote +
      shadowNote,
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Vault-relative path of the draft document to promote",
        },
        agent: agentProperty,
        run_id: runIdProperty,
        base_version: baseVersionProperty,
      },
      required: ["path", "agent"],
      additionalProperties: false,
    },
    outputSchema: writeResultSchema({
      description: "The applied promotion. Status is always 'canonical' on success.",
      actions: ["promote"],
      statuses: ["canonical"],
    }),
    // The review-journal decision is recorded here, at the tool entry point,
    // not inside vaultPromote: vault_ratify dispatches vaultPromote directly
    // and records its own staged decision, so a ratified promote counts once.
    handler: async (vaultRoot, args, access) => {
      const result = await vaultPromote(vaultRoot, args, access);
      if (result.ok) {
        appendReviewEvents(vaultRoot, [
          {
            ev: "decision",
            surface: "promote",
            item: docReviewItem(result.value.path),
            action: "promote",
            decided_by_kind: principalKindForVault(vaultRoot, access?.user),
            changed_anything: result.value.shadow !== true,
            at: new Date().toISOString(),
          },
        ]);
      }
      return result;
    },
  },
  {
    name: "vault_deprecate",
    title: "Deprecate a document",
    annotations: { destructiveHint: true },
    description:
      "Mark a document deprecated. A reason is required; optionally record " +
      "the document that supersedes it. Deprecating a canonical document " +
      "requires the promote grant. Auto-commits." +
      staleRetryNote +
      shadowNote,
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Vault-relative path of the document to deprecate",
        },
        reason: {
          type: "string",
          description: "Why the document is being deprecated",
        },
        superseded_by: {
          type: "string",
          description: "Optional vault-relative path of the document that replaces this one",
        },
        predecessor_valid_until: boundaryProperty,
        agent: agentProperty,
        run_id: runIdProperty,
        base_version: baseVersionProperty,
      },
      required: ["path", "reason", "agent"],
      additionalProperties: false,
    },
    outputSchema: writeResultSchema({
      description: "The applied deprecation. Status is always 'deprecated' on success.",
      actions: ["deprecate"],
      statuses: ["deprecated"],
    }),
    handler: (vaultRoot, args, access) => vaultDeprecate(vaultRoot, args, access),
  },
  {
    name: "vault_set_confidence",
    title: "Set a document's confidence",
    annotations: { destructiveHint: true },
    description:
      "Change only a document's confidence level (low | medium | high), leaving " +
      "its status and body untouched. A reason is required and recorded. Rejects " +
      "if the confidence is already at the target. Auto-commits." +
      staleRetryNote +
      shadowNote,
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Vault-relative path of the document",
        },
        confidence: {
          type: "string",
          enum: [...CONFIDENCES],
          description: "The new confidence level",
        },
        reason: {
          type: "string",
          description: "Why the confidence is changing (recorded in the commit and provenance)",
        },
        agent: agentProperty,
        run_id: runIdProperty,
        base_version: baseVersionProperty,
      },
      required: ["path", "confidence", "reason", "agent"],
      additionalProperties: false,
    },
    outputSchema: writeResultSchema({
      description:
        "The applied confidence change. Status is unchanged — only the " +
        "document's confidence and the 'updated' / 'updated_by' stamps moved.",
      actions: ["confidence-set"],
    }),
    handler: (vaultRoot, args, access) => vaultSetConfidence(vaultRoot, args, access),
  },
  {
    name: "vault_set_tier",
    title: "Set a document's write-protection tier",
    annotations: { destructiveHint: true },
    description:
      "Change only a document's write-protection tier (source | compiled | " +
      "manual), leaving its body untouched. `source` bodies are immutable; " +
      "`manual` bodies only accept rewrites from a human:* identity; " +
      "`compiled` and unset are unenforced. This is the escape hatch for the " +
      "tier guards: demote first (a reason is required and the change is " +
      "logged for lint review), then write. Moving a doc away from 'manual' " +
      "requires a human:* identity. Rejects if the tier is already at the " +
      "target. Auto-commits." +
      staleRetryNote +
      shadowNote,
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Vault-relative path of the document",
        },
        tier: {
          type: "string",
          enum: [...TIERS],
          description: "The new tier",
        },
        reason: {
          type: "string",
          description: "Why the tier is changing (recorded in the commit and provenance)",
        },
        agent: agentProperty,
        run_id: runIdProperty,
        base_version: baseVersionProperty,
      },
      required: ["path", "tier", "reason", "agent"],
      additionalProperties: false,
    },
    outputSchema: writeResultSchema({
      description:
        "The applied tier change. Status is unchanged — only the document's " +
        "write-protection tier and the 'updated' / 'updated_by' stamps moved.",
      actions: ["tier-set"],
    }),
    handler: (vaultRoot, args, access) => vaultSetTier(vaultRoot, args, access),
  },
  {
    name: "vault_supersede",
    title: "Supersede a document",
    annotations: { destructiveHint: true },
    description:
      "Mark a document superseded by a named successor. Sets status=superseded " +
      "and superseded_by; the successor must already exist. Superseding a " +
      "canonical document requires the promote grant. Refuses a write " +
      "that would close a superseded_by loop; a successor that is itself " +
      "superseded or deprecated returns a successor_warning. Distinct from " +
      "vault_deprecate (which sets status=deprecated with an optional " +
      "successor). Auto-commits." +
      shadowNote,
    inputSchema: {
      type: "object",
      properties: {
        old_path: {
          type: "string",
          description: "Vault-relative path of the document being superseded",
        },
        new_path: {
          type: "string",
          description: "Vault-relative path of the successor that replaces it (must exist)",
        },
        reason: {
          type: "string",
          description: "Optional reason recorded in the commit message",
        },
        predecessor_valid_until: boundaryProperty,
        agent: agentProperty,
        run_id: runIdProperty,
        base_version: baseVersionProperty,
      },
      required: ["old_path", "new_path", "agent"],
      additionalProperties: false,
    },
    outputSchema: writeResultSchema({
      description:
        "The applied supersession, reported for the OLD document (path is " +
        "old_path). Status is always 'superseded' on success.",
      actions: ["supersede"],
      statuses: ["superseded"],
      properties: {
        successor_warning: {
          type: "string",
          description:
            "Advisory, present when the successor is itself superseded or " +
            "deprecated. The write landed.",
        },
      },
    }),
    handler: (vaultRoot, args, access) => vaultSupersede(vaultRoot, args, access),
  },
  {
    name: "vault_unsupersede",
    title: "Reverse a supersede",
    annotations: { destructiveHint: true },
    description:
      "Reverse a supersession: clear superseded_by and return a superseded " +
      "document to draft, logged as its own provenance action. A reason is " +
      "required. Always lands on draft; use vault_promote afterwards to return " +
      "it to canonical. Requires the promote grant; a propose-only role stages " +
      "an 'unsupersede' action for vault_ratify. The successor is not modified, " +
      "and an existing valid_until is left in place with a hint. Auto-commits." +
      staleRetryNote +
      shadowNote,
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Vault-relative path of the superseded document",
        },
        reason: {
          type: "string",
          description: "Why the supersession is being reversed (recorded in commit and provenance)",
        },
        agent: agentProperty,
        run_id: runIdProperty,
        base_version: baseVersionProperty,
      },
      required: ["path", "reason", "agent"],
      additionalProperties: false,
    },
    outputSchema: writeResultSchema({
      description: "The applied reversal. Status is always 'draft' on success.",
      actions: ["unsupersede"],
      statuses: ["draft"],
      properties: {
        hint: {
          type: "string",
          description:
            "Present only when the document still declares a valid_until: how " +
            "to clear it if closing the window was part of the mistake.",
        },
      },
    }),
    handler: (vaultRoot, args, access) => vaultUnsupersede(vaultRoot, args, access),
  },
  {
    name: "vault_merge",
    title: "Merge two documents into one",
    annotations: { destructiveHint: true },
    description:
      "Combine two source documents into a target and supersede both sources to " +
      "point at it, all in one commit. The merged body is supplied by the caller " +
      "— vault_merge does not synthesize prose. target_path may equal path_a (to " +
      "fold B into A) or be a new path. The target's frontmatter inherits " +
      "path_a's (provenance becomes 'synthesized') unless overridden. Merging " +
      "a canonical source away requires the promote grant. Auto-commits." +
      shadowNote,
    inputSchema: {
      type: "object",
      properties: {
        path_a: {
          type: "string",
          description: "Vault-relative path of the first source document",
        },
        path_b: {
          type: "string",
          description: "Vault-relative path of the second source document",
        },
        target_path: {
          type: "string",
          description: "Vault-relative path of the merge target (may equal path_a, or be new)",
        },
        body: {
          type: "string",
          description: "The merged markdown body for the target (no frontmatter)",
        },
        frontmatter: {
          type: "object",
          description:
            "Optional frontmatter overrides for the target. Defaults to path_a's " +
            "frontmatter with provenance set to 'synthesized'.",
          additionalProperties: true,
        },
        predecessor_valid_until: boundaryProperty,
        agent: agentProperty,
        run_id: runIdProperty,
      },
      required: ["path_a", "path_b", "target_path", "body", "agent"],
      additionalProperties: false,
    },
    outputSchema: writeResultSchema({
      description:
        "The applied merge, reported for the TARGET document (path is " +
        "target_path); the superseded sources are written under the same " +
        "commit and are not enumerated here. 'commit' covers all three files, " +
        "and 'indexUpdated' is true only when every written file reindexed.",
      actions: ["merge"],
    }),
    handler: (vaultRoot, args, access) => vaultMerge(vaultRoot, args, access),
  },
];
