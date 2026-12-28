// Compiled dependency graph (#233) — `consumes` edges, the third edge
// provenance class alongside declared (`sources` frontmatter) and earned
// (`derives_from`). See the 2026-07-17 through-line spec: a compiled edge is
// mechanically certain — the run demonstrably read these inputs before
// writing this artifact — which is what licenses hard tier-0/1 verdicts on
// it, unlike a declared claim or an earned inference.
//
// Producer: run correlation, not a compiler. When a write carrying a
// `run_id` lands, every path that run read beforehand (read-log.ts) becomes
// one consumes edge (artifact —consumes→ unit). No LLM, no parsing of the
// artifact; uninstrumented writes simply have no compiled edges.
//
// Store: append-only .daftari/consumes.jsonl is CANONICAL — never a SQLite
// table, because index.db is ephemeral by house rule and compile history
// must survive a reindex. Same pattern as edges.jsonl. Edges are never
// deleted or rewritten: each compile of an artifact appends a fresh edge
// group stamped with (run_id, compile_ts), and "current" is derived at read
// time as the newest compile group per artifact. History of "what did this
// artifact depend on at compile N" is a free scan of the log.
//
// v1 vocabulary, deliberately coarse (#233 discussion):
// - edge_type reflects the CONSUMPTION MODE the producer observed. The only
//   v1 mode is "whole-doc-read" (vault_read serves the entire document).
//   Future modes (field-level reads, search-hit reads) extend the taxonomy;
//   an edge always carries the mode that minted it — never untyped.
// - fields is ["*"] for whole-doc consumption: the run read everything, so
//   tier-1 field-level skips are not licensed for these edges. Honest over
//   precise; the edge-type-distribution experiment decides if finer
//   granularity pays.

import { mkdirSync, readFileSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { type ParsedDocument, parseDocument } from "../frontmatter/parser.js";
import { err, ok, type Result } from "../frontmatter/types.js";
import { resolveVaultPath } from "../storage/local.js";
import { sha256Hex } from "../utils/hash.js";
import { inputReadsForRun, type ReadLogEntry, readReadLog } from "./read-log.js";
import { BOOKKEEPING_FIELDS } from "./tier1.js";

export const CONSUMES_EDGE_TYPES = ["whole-doc-read"] as const;
export type ConsumesEdgeType = (typeof CONSUMES_EDGE_TYPES)[number];

export interface ConsumesEdge {
  artifact: string; // the written document
  unit: string; // a document the run read before writing the artifact
  edge_type: ConsumesEdgeType;
  fields: string[]; // ["*"] = whole doc (v1)
  run_id: string;
  compile_ts: string; // Group identity and ordering, never proof of a read.
  // One known revision across all observations in this run. Legacy edges
  // have no read_ts/read_version, even those with a save-time unit_hash.
  read_ts?: string;
  read_version?: string;
  read_issue?: "unversioned" | "multiple";
  unit_hash?: string; // CRLF-insensitive comparison hash (see unitContentHash)
  content_hash?: string; // Only consulted to distinguish bookkeeping from a second edit.
}

// Keep version byte-exact for optimistic writes. For change detection a
// checkout switching line endings alone does not change the claim.
export function unitContentHash(text: string): string {
  return sha256Hex(text.replace(/\r\n/g, "\n"));
}

// A logged timestamp/author update can explain a byte mismatch, but cannot
// rule out an independent external edit. Compare everything except those
// fields before calling such a change compatible. Never retain raw values.
export function nonBookkeepingHash(doc: ParsedDocument): string | undefined {
  try {
    // A save orders keys and fills optional defaults. Use the schema for
    // missing fields only. Preserve authored values, including extensions,
    // and never replace invalid data with the validator's fallback values.
    const authored = Object.entries(doc.raw).filter(([, value]) => value != null);
    const fields = {
      ...(doc.validation.valid ? doc.frontmatter : {}),
      ...Object.fromEntries(authored),
    };
    for (const key of BOOKKEEPING_FIELDS) delete fields[key];
    const text = JSON.stringify([fields, doc.content.replace(/\r\n/g, "\n")], (_, value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((k) => [k, value[k]]),
      );
    });
    return sha256Hex(text);
  } catch {
    // E.g. a recursive YAML alias. The read still has an exact version.
    return undefined;
  }
}

// Read current content only at assessment, once per unit per request. Only
// parse on the exceptional path where a bookkeeping write needs checking.
export type UnitHasher = (unit: string, contentOnly?: boolean) => string | null;
export function unitHasher(vaultRoot: string): UnitHasher {
  const memo = new Map<string, { text: string; hash: string; content?: string | null } | null>();
  return (unit, contentOnly) => {
    let seen = memo.get(unit);
    if (seen === undefined) {
      const path = resolveVaultPath(vaultRoot, unit);
      seen = null;
      if (path.ok) {
        try {
          const text = readFileSync(path.value.absPath, "utf-8");
          seen = { text, hash: unitContentHash(text) };
        } catch {
          // A missing or unreadable unit cannot confirm a previous observation.
        }
      }
      memo.set(unit, seen);
    }
    if (!seen) return null;
    if (!contentOnly) return seen.hash;
    if (seen.content === undefined) {
      const parsed = parseDocument(seen.text);
      seen.content = parsed.ok ? (nonBookkeepingHash(parsed.value) ?? null) : null;
    }
    return seen.content;
  };
}

const revision = /^[0-9a-f]{64}$/;

export function hasReadBaseline(
  edge: ConsumesEdge,
): edge is ConsumesEdge & { read_ts: string; read_version: string } {
  return (
    !edge.read_issue &&
    typeof edge.read_version === "string" &&
    revision.test(edge.read_version) &&
    typeof edge.unit_hash === "string" &&
    revision.test(edge.unit_hash) &&
    typeof edge.read_ts === "string" &&
    Date.parse(edge.read_ts) <= Date.parse(edge.compile_ts)
  );
}

// Never choose the first or last of *different* versions. A new run is
// the existing way to say which evidence the author reconsidered.
function observedInput(
  reads: ReadLogEntry[],
): Pick<ConsumesEdge, "read_ts" | "read_version" | "unit_hash" | "content_hash" | "read_issue"> {
  const first = reads[0];
  if (
    reads.some(
      (r) =>
        !r.version ||
        !revision.test(r.version) ||
        !Number.isFinite(Date.parse(r.timestamp)) ||
        (r.unit_hash !== undefined && !revision.test(r.unit_hash)),
    )
  )
    return { read_issue: "unversioned" };
  if (reads.some((r) => r.version !== first.version || r.unit_hash !== first.unit_hash)) {
    return { read_issue: "multiple" };
  }
  return {
    read_ts: first.timestamp,
    read_version: first.version,
    unit_hash: first.unit_hash ?? first.version,
    ...(first.content_hash ? { content_hash: first.content_hash } : {}),
  };
}

export interface CompiledEdgeCoverageSummary {
  status: "no-data" | "partial" | "complete";
  total_documents: number;
  instrumented_documents: number;
  uninstrumented_documents: number;
  message: string;
}

export function consumesPath(vaultRoot: string): string {
  return join(vaultRoot, ".daftari", "consumes.jsonl");
}

// Mints the consumes edges for one landed write: one edge per unique path
// the run read (excluding the artifact itself — a read-modify-write is not a
// self-dependency). A run that read nothing mints nothing. Append-only; a
// re-compile of the same artifact appends a new edge group rather than
// touching the old one.
export async function mintConsumesEdges(
  vaultRoot: string,
  input: { artifact: string; runId: string; timestamp?: string },
): Promise<Result<{ minted: number }, Error>> {
  const log = await readReadLog(vaultRoot);
  if (!log.ok) return log;
  const inputs = inputReadsForRun(log.value, input.runId);
  inputs.delete(input.artifact);
  if (inputs.size === 0) return ok({ minted: 0 });

  const compileTs = input.timestamp ?? new Date().toISOString();
  const lines = Array.from(inputs, ([unit, reads]) =>
    JSON.stringify({
      artifact: input.artifact,
      unit,
      edge_type: "whole-doc-read",
      fields: ["*"],
      run_id: input.runId,
      compile_ts: compileTs,
      ...observedInput(reads),
    } satisfies ConsumesEdge),
  );
  try {
    mkdirSync(join(vaultRoot, ".daftari"), { recursive: true });
    await appendFile(consumesPath(vaultRoot), `${lines.join("\n")}\n`);
    return ok({ minted: inputs.size });
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return err(new Error(`cannot append consumes edges: ${reason}`));
  }
}

// Reads every edge back, append order. Missing log → empty; corrupt lines
// skipped.
export async function listConsumesEdges(vaultRoot: string): Promise<Result<ConsumesEdge[], Error>> {
  let raw: string;
  try {
    raw = await readFile(consumesPath(vaultRoot), "utf-8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return ok([]);
    const reason = e instanceof Error ? e.message : String(e);
    return err(new Error(`cannot read consumes log: ${reason}`));
  }
  const edges: ConsumesEdge[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as ConsumesEdge;
      if (typeof parsed.artifact === "string" && typeof parsed.unit === "string") {
        edges.push(parsed);
      }
    } catch {
      // Skip a corrupt line; the log is append-only and best-effort.
    }
  }
  return ok(edges);
}

// Collapses the append-only history to the CURRENT edge set: for each
// artifact, the edges of its newest compile group (latest compile_ts; ties
// resolved by append order — later lines supersede). Superseded groups stay
// in the log untouched; supersession is derived, never written.
export function currentConsumesEdges(all: ConsumesEdge[]): ConsumesEdge[] {
  const latest = new Map<string, ConsumesEdge>();
  for (const e of all) {
    const seen = latest.get(e.artifact);
    if (!seen || e.compile_ts >= seen.compile_ts) latest.set(e.artifact, e);
  }
  return all.filter((e) => {
    const group = latest.get(e.artifact);
    return group?.compile_ts === e.compile_ts && group.run_id === e.run_id;
  });
}

// Coverage is deliberately narrower than correctness: an artifact is
// instrumented when its CURRENT compile group contains at least one observed
// input. The summary never claims that every expected input was captured or
// that any document is fresh. That is enough to distinguish a machine-local
// consumes substrate that is absent (including a fresh clone) from one that
// has actually observed compiled dependencies.
export function compiledEdgeCoverageSummary(
  documentPaths: string[],
  all: ConsumesEdge[],
): CompiledEdgeCoverageSummary {
  const documents = new Set(documentPaths);
  const instrumented = new Set(
    currentConsumesEdges(all)
      .map((edge) => edge.artifact)
      .filter((artifact) => documents.has(artifact)),
  ).size;
  const total = documents.size;
  const uninstrumented = total - instrumented;
  const status = instrumented === 0 ? "no-data" : uninstrumented === 0 ? "complete" : "partial";
  const message =
    status === "no-data"
      ? `no compiled-edge data (${uninstrumented} docs uninstrumented)`
      : status === "complete"
        ? `compiled-edge data observed for all ${total} docs`
        : `compiled-edge data observed for ${instrumented} of ${total} docs (${uninstrumented} uninstrumented)`;
  return {
    status,
    total_documents: total,
    instrumented_documents: instrumented,
    uninstrumented_documents: uninstrumented,
    message,
  };
}

// Forward query: the units the artifact's current compile consumed.
export function forwardConsumes(all: ConsumesEdge[], artifact: string): ConsumesEdge[] {
  return currentConsumesEdges(all).filter((e) => e.artifact === artifact);
}

// Reverse query: the artifacts whose current compile consumed the unit —
// the dependents a change to the unit may break (tier dispatch reads this).
export function reverseConsumes(all: ConsumesEdge[], unit: string): ConsumesEdge[] {
  return currentConsumesEdges(all).filter((e) => e.unit === unit);
}
