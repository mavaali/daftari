// Edge staleness (#234) — per-edge upstream-change compatibility, derived
// from tier-1 verdicts (#232) over the edge provenance classes (#233).
//
// This is deliberately the THIRD staleness vocabulary in the tree, scoped
// against the two that already exist rather than replacing them:
//
//   - TTL decay (staleness.ts): time-based confidence of the DOCUMENT
//     ITSELF — "this doc is old", regardless of what it depends on.
//   - Audit staleness (audit/checks/staleness.ts): mtime ordering along the
//     link graph, CI-gated — "this doc is older than something it links to".
//   - Edge staleness (this module): "this ARTIFACT is stale WITH RESPECT TO
//     a specific upstream unit, and here is what the tiers say about the
//     pending change." Never a global freshness score.
//
// Classes, not a boolean (#234's core design point):
//
//   current            — upstream unchanged since the edge's baseline.
//   pending-compatible — upstream changed, tier 1 certified the change
//                        misses this dependent (cosmetic staleness).
//   pending-broken     — upstream changed and tier 1 issued a hard hit;
//                        reads of the artifact serve known-wrong context.
//                        Only this class is an incident.
//   pending-unchecked  — upstream changed but the structure cannot decide
//                        (declared claim / earned inference — the tier-2
//                        residual), or the observation is missing, ambiguous
//                        or insufficient to verify a bookkeeping change.
//
// Tier-2 verdicts refine the residual (#232 tier 2): when a recorded
// semantic verdict covers the pair's CURRENT change (judged_change_ts not
// older than the unit's latest landed write), pending-unchecked resolves to
// pending-compatible (still-valid) or pending-broken (broken, with the
// logged tension named in the reason). A stale verdict — the unit changed
// again after the judgment — covers nothing and the pair re-queues.
// Compiled edges never consult verdicts: mechanical certainty is not
// overridable by a semantic opinion.
//
// Because tier 1 is deterministic and free, classification RUNS AT QUERY
// TIME — there is no verdict store that can itself go stale. "Reading tier
// verdicts" (the issue's phrasing) means running the SAME dispatch the
// vault_tier1 tool runs — classifyEdge delegates to tier1Dispatch, so the
// verdict semantics (field overlap, bookkeeping, class ceilings) cannot
// drift between the two surfaces. The dispatch rule carries over exactly:
// only a compiled edge can make pending-broken (a hard verdict needs
// mechanical certainty); declared and earned changes park in
// pending-unchecked until tier 2 exists.
//
// Baselines per class:
//   compiled — the observed read time. Legacy compile_ts can still prove
//              later changes but cannot confirm what the author read.
//   declared — the artifact's own latest logged write: the last moment the
//              author could have seen the cited unit. No provenance for the
//              artifact → no baseline → pending-unchecked (never checked).
//   earned   — the edge's lastRederived: the last time the derivation
//              survived a re-test.
//
// Out-of-band changes (T06): the provenance log only sees Daftari's own
// writes. New compiled edges carry the unit's hash at read time. When a
// UnitHasher is supplied, compare the current file with the observation.
// If a logged bookkeeping update could explain the difference, check the
// non-bookkeeping content too. An unexplained mismatch runs tier-1 over all
// consumed fields. Edges predating unit_hash retain provenance-only detection.

import {
  type ConsumesEdge,
  forwardConsumes,
  hasReadBaseline,
  listConsumesEdges,
  type UnitHasher,
} from "./consumes.js";
import { type ProvenanceEntry, readProvenanceLog } from "./provenance.js";
import { bucketHiddenDownstream, type HiddenDownstream } from "./tension-blast.js";
import {
  changedFieldsFromProvenance,
  contentChangedFields,
  type Tier1EdgeClass,
  tier1Dispatch,
} from "./tier1.js";
import { coveringVerdict, latestUnitChangeTs, NO_CHANGE_TS, type Tier2Verdict } from "./tier2.js";

export type EdgeStalenessClass =
  | "current"
  | "pending-unchecked"
  | "pending-compatible"
  | "pending-broken"
  | "unverifiable";

export interface UpstreamStaleness {
  unit: string;
  // Present only when this compiled edge pins a single observed revision.
  read_version?: string;
  edge_class: Tier1EdgeClass;
  staleness: EdgeStalenessClass;
  // ISO timestamp the classification measured change from; null when no
  // baseline is derivable (which forces pending-unchecked).
  baseline: string | null;
  // Accumulated content fields the unit's writes touched since the baseline
  // (bookkeeping stripped). Empty for current and for bookkeeping-only churn.
  changed_fields: string[];
  reason: string;
}

// Reason on an unverifiable row whose unit is gone from disk. Only callers
// who can read every collection (and the no-access operator) ever see it
// named; a restricted reader gets the coarse hidden bucket (#416).
export const SOURCE_DELETED_REASON = "source deleted from the vault or no longer readable on disk";

export interface UpstreamStalenessSummary {
  current: number;
  pending_unchecked: number;
  pending_compatible: number;
  pending_broken: number;
  unverifiable: number;
}

// The unit's content writes since the baseline, folded to one changed-field
// set. `writes` distinguishes "nothing happened" (current) from "only
// bookkeeping churn" (compatible): both have empty changed fields.
export function changedFieldsSince(
  provenance: ProvenanceEntry[],
  unit: string,
  baseline: string,
): { changed: string[]; writes: number } {
  const fields: string[] = [];
  let writes = 0;
  for (const e of provenance) {
    if (e.file !== unit || e.action === "rejected_stale" || e.timestamp <= baseline) continue;
    writes += 1;
    fields.push(...changedFieldsFromProvenance(e));
  }
  return { changed: contentChangedFields(fields), writes };
}

// Classifies one upstream edge by running the tier-1 dispatch on it and
// mapping the verdict: unaffected → pending-compatible (the change certifiably
// misses), affected → pending-broken (hard hit — compiled edges only, by the
// class ceiling), possibly-affected / semantic-review → pending-unchecked.
function classifyEdge(input: {
  artifact: string;
  unit: string;
  edgeClass: Tier1EdgeClass;
  baseline: string | null;
  provenance: ProvenanceEntry[];
  compiledEdge?: ConsumesEdge;
  verdicts?: Tier2Verdict[];
  isVerifiable?: (unit: string) => boolean;
  unitHash?: UnitHasher;
  canNameDeleted?: boolean;
}): UpstreamStaleness {
  const identity = { unit: input.unit, edge_class: input.edgeClass, baseline: input.baseline };
  const edge = input.compiledEdge;
  const verifiable = !input.isVerifiable || input.isVerifiable(input.unit);
  // A reindex drops a deleted unit. Only an unrestricted caller may
  // distinguish that case from an unreadable or unindexed source.
  const onDiskHash =
    (verifiable || input.canNameDeleted) && edge ? input.unitHash?.(input.unit) : undefined;
  if (!verifiable || onDiskHash === null) {
    return {
      ...identity,
      staleness: "unverifiable",
      changed_fields: [],
      reason: onDiskHash === null ? SOURCE_DELETED_REASON : "source not in your readable vault",
    };
  }
  const base = {
    ...identity,
    ...(edge && hasReadBaseline(edge) ? { read_version: edge.read_version } : {}),
  };
  // The tier-2 residual: a covering semantic verdict decides what structure
  // could not. Consulted on BOTH pending-unchecked paths (no-baseline and
  // structurally-undecidable) — only the unit's CURRENT change counts; a
  // verdict from before the latest landed write covers nothing.
  const tier2Resolved = (changedFields: string[]): UpstreamStaleness | null => {
    if (!input.verdicts || input.verdicts.length === 0) return null;
    const covering = coveringVerdict(input.verdicts, {
      artifact: input.artifact,
      unit: input.unit,
      edgeClass: input.edgeClass,
      latestChangeTs: latestUnitChangeTs(input.provenance, input.unit) ?? NO_CHANGE_TS,
    });
    if (!covering) return null;
    return covering.verdict === "still-valid"
      ? {
          ...base,
          staleness: "pending-compatible",
          changed_fields: changedFields,
          reason: `tier-2 semantic verdict: still valid as of ${covering.judged_change_ts}`,
        }
      : {
          ...base,
          staleness: "pending-broken",
          changed_fields: changedFields,
          reason: `tier-2 semantic verdict: broken${covering.tension_id ? ` — tension ${covering.tension_id}` : ""}`,
        };
  };
  if (input.baseline === null) {
    return (
      tier2Resolved([]) ?? {
        ...base,
        staleness: "pending-unchecked",
        changed_fields: [],
        reason: "no baseline — the dependency predates provenance instrumentation, never checked",
      }
    );
  }
  const { changed, writes } = changedFieldsSince(input.provenance, input.unit, input.baseline);
  const mismatch = edge?.unit_hash && onDiskHash && onDiskHash !== edge.unit_hash;
  // A metadata-only write and an unlogged edit can happen together. Only
  // suppress the mismatch if the served non-bookkeeping content still agrees.
  let extraEdit = false;
  if (mismatch && writes > 0 && changed.length === 0) {
    const content = edge.content_hash && input.unitHash?.(input.unit, true);
    if (!content) {
      return {
        ...base,
        staleness: "pending-unchecked",
        changed_fields: [],
        reason: "Cannot verify whether bookkeeping alone explains the changed revision.",
      };
    }
    extraEdit = content !== edge.content_hash;
  }
  if (mismatch && (writes === 0 || extraEdit)) {
    // No logged content write explains the mismatch (including same-tick edits).
    // As with any untracked content change, assume all consumed fields.
    const verdict = tier1Dispatch({
      unit: input.unit,
      changedFields: edge.fields,
      compiled: [edge],
      declaredDependents: [],
      earnedDependents: [],
    })[0];
    return {
      ...base,
      staleness: verdict?.verdict === "unaffected" ? "pending-compatible" : "pending-broken",
      changed_fields: contentChangedFields(edge.fields),
      reason:
        "Content differs from the baseline without a later logged content write. " +
        "The source may have changed outside Daftari or in the same clock tick.",
    };
  }
  if (edge && !hasReadBaseline(edge) && changed.length === 0) {
    // An unchanged save-time snapshot says nothing about what the writer
    // saw. Retain proof of a later change when available.
    return {
      ...base,
      staleness: "pending-unchecked",
      changed_fields: [],
      reason:
        edge.read_issue === "multiple"
          ? "The run read multiple revisions. Review the source in a fresh run."
          : "The source revision read by this run is unknown. Review it in a fresh run.",
    };
  }
  if (writes === 0) {
    return {
      ...base,
      staleness: "current",
      changed_fields: [],
      reason: "unchanged since baseline",
    };
  }
  const verdict = tier1Dispatch({
    unit: input.unit,
    changedFields: changed,
    compiled: input.compiledEdge ? [input.compiledEdge] : [],
    declaredDependents: input.edgeClass === "declared" ? [input.artifact] : [],
    earnedDependents: input.edgeClass === "earned" ? [input.artifact] : [],
  })[0];
  if (!verdict) {
    // Unreachable: every class above supplies exactly one dependent.
    return { ...base, staleness: "pending-unchecked", changed_fields: changed, reason: "" };
  }
  const staleness: EdgeStalenessClass =
    verdict.verdict === "unaffected"
      ? "pending-compatible"
      : verdict.verdict === "affected"
        ? "pending-broken"
        : "pending-unchecked";
  if (staleness === "pending-unchecked") {
    const resolved = tier2Resolved(changed);
    if (resolved) return resolved;
  }
  return { ...base, staleness, changed_fields: changed, reason: verdict.reason };
}

export interface CompiledStaleContext {
  consumes: ConsumesEdge[];
  provenance: ProvenanceEntry[];
}

// Loads the two logs that back compiled-edge classification, with the
// uninstrumented fast path: an absent or empty consumes log resolves to an
// empty context WITHOUT touching the provenance log — zero compiled edges
// means every broken count is provably zero, so the hottest tools pay ~one
// ENOENT check on vaults that never opted into run correlation. Returns
// null on a log-read error; serve-path callers treat that as
// "uninstrumented" (telemetry is best-effort), never as a failed request.
export async function loadCompiledStaleContext(
  vaultRoot: string,
): Promise<CompiledStaleContext | null> {
  const consumes = await listConsumesEdges(vaultRoot);
  if (!consumes.ok) return null;
  if (consumes.value.length === 0) return { consumes: [], provenance: [] };
  const provenance = await readProvenanceLog(vaultRoot);
  if (!provenance.ok) return null;
  return { consumes: consumes.value, provenance: provenance.value };
}

// Compiled-edge staleness for one artifact — the read/search hot path. Only
// compiled edges can be pending-broken, so this is the complete broken set.
// `consumes` may be the full log or an already-collapsed current set: the
// newest-compile-group collapse is idempotent, so batch callers (search)
// collapse once and pass the result through per hit.
//
// `unitHash` (consumes.unitHasher) turns on out-of-band detection. Omitting
// it keeps the provenance-only behaviour.
export function compiledUpstreamStaleness(
  artifact: string,
  consumes: ConsumesEdge[],
  provenance: ProvenanceEntry[],
  isVerifiable?: (unit: string) => boolean,
  unitHash?: UnitHasher,
  canNameDeleted = false,
): UpstreamStaleness[] {
  return forwardConsumes(consumes, artifact)
    .filter((e) => e.unit !== artifact)
    .map((e) =>
      classifyEdge({
        artifact,
        unit: e.unit,
        edgeClass: "compiled",
        baseline: hasReadBaseline(e) ? e.read_ts : e.compile_ts,
        provenance,
        compiledEdge: e,
        isVerifiable,
        unitHash,
        canNameDeleted,
      }),
    );
}

// Full three-class report for one artifact. Declared and earned rows extend
// the compiled set; a unit reachable through several classes keeps one row
// per class — the baselines (and therefore the verdicts) genuinely differ.
export function upstreamStaleness(input: {
  artifact: string;
  consumes: ConsumesEdge[];
  provenance: ProvenanceEntry[];
  declaredUnits: string[];
  earned: { unit: string; lastRederived: string }[];
  // Recorded tier-2 semantic verdicts (#232). Optional: the compiled-only
  // hot path never loads them; the vault_staleness / tier-2 queue surfaces
  // do, so the residual reflects judgments already paid for.
  verdicts?: Tier2Verdict[];
  isVerifiable?: (unit: string) => boolean;
  unitHash?: UnitHasher;
  canNameDeleted?: boolean;
}): UpstreamStaleness[] {
  const rows = compiledUpstreamStaleness(
    input.artifact,
    input.consumes,
    input.provenance,
    input.isVerifiable,
    input.unitHash,
    input.canNameDeleted,
  );

  // Declared baseline: the artifact's own latest landed write.
  const artifactWrites = input.provenance.filter(
    (e) => e.file === input.artifact && e.action !== "rejected_stale",
  );
  const declaredBaseline = artifactWrites[artifactWrites.length - 1]?.timestamp ?? null;
  for (const unit of input.declaredUnits) {
    if (unit === input.artifact) continue;
    rows.push(
      classifyEdge({
        artifact: input.artifact,
        unit,
        edgeClass: "declared",
        baseline: declaredBaseline,
        provenance: input.provenance,
        verdicts: input.verdicts,
        isVerifiable: input.isVerifiable,
      }),
    );
  }

  for (const e of input.earned) {
    if (e.unit === input.artifact) continue;
    rows.push(
      classifyEdge({
        artifact: input.artifact,
        unit: e.unit,
        edgeClass: "earned",
        baseline: e.lastRederived,
        provenance: input.provenance,
        verdicts: input.verdicts,
        isVerifiable: input.isVerifiable,
      }),
    );
  }

  return rows.sort(
    (a, b) => a.unit.localeCompare(b.unit) || a.edge_class.localeCompare(b.edge_class),
  );
}

// THE disclosure split for every reader-facing staleness surface (#217):
// edges whose upstream unit the caller can read are disclosed in full (by
// omission of the rest); unreadable units surface ONLY as a coarse
// none/some/many bucket over their pending edges — never an exact count,
// never a severity class. vault_read, vault_search, and vault_staleness all
// call this one helper so the invariant cannot drift between surfaces.
//
// Unverifiable rows (deleted units) are ALWAYS coarsened into the hidden
// bucket for RBAC-scoped callers, regardless of path-prefix readability.
// A deleted doc's collection can only be guessed from its path (frontmatter
// is gone); that guess can diverge from the collection it had while alive,
// which would make "deleted" distinguishable from "RBAC-hidden" — an
// existence oracle (#416). The operator (no-access) path bypasses this
// split entirely and still receives named rows, and so does a caller whose
// role reads every collection (`seesAll`): with nothing hidden from them,
// deleted cannot be confused with hidden, so the oracle does not exist and
// a lost source is named instead of reported as "outside your read scope".
export function splitUpstreamVisibility(
  rows: UpstreamStaleness[],
  isReadable: (unit: string) => boolean,
  seesAll = false,
): { visible: UpstreamStaleness[]; hiddenPending: HiddenDownstream } {
  const visible: UpstreamStaleness[] = [];
  let hiddenPendingCount = 0;
  for (const r of rows) {
    // Unverifiable units (deleted, or unreadable) must never be NAMED to an
    // RBAC-scoped caller: a deleted doc's collection can only be guessed from
    // its path prefix (its frontmatter is gone), which can diverge from the
    // collection it had while alive — naming it would distinguish "deleted"
    // from "hidden", an existence oracle (#416/#217). They fold into the
    // coarse bucket, identical to a hidden-but-alive unit. The operator
    // (no-access) path bypasses this split and still sees named rows.
    if (r.staleness === "unverifiable" && !seesAll) {
      hiddenPendingCount += 1;
      continue;
    }
    if (seesAll || isReadable(r.unit)) visible.push(r);
    else if (r.staleness !== "current") hiddenPendingCount += 1;
  }
  return { visible, hiddenPending: bucketHiddenDownstream(hiddenPendingCount) };
}

export function summarizeUpstream(rows: UpstreamStaleness[]): UpstreamStalenessSummary {
  const summary: UpstreamStalenessSummary = {
    current: 0,
    pending_unchecked: 0,
    pending_compatible: 0,
    pending_broken: 0,
    unverifiable: 0,
  };
  for (const r of rows) {
    if (r.staleness === "current") summary.current += 1;
    else if (r.staleness === "pending-unchecked") summary.pending_unchecked += 1;
    else if (r.staleness === "pending-compatible") summary.pending_compatible += 1;
    else if (r.staleness === "pending-broken") summary.pending_broken += 1;
    else summary.unverifiable += 1;
  }
  return summary;
}
