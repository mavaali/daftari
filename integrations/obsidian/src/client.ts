import { randomUUID } from "node:crypto";
import type { Confidence, Provenance, Stance } from "../../../src/frontmatter/types.js";
import type { HybridHit } from "../../../src/search/hybrid.js";
import type { AssertResult } from "../../../src/tools/positions.js";
import type { VaultReadResult } from "../../../src/tools/read.js";
import { reviewRequired, transport } from "./rpc.js";
import { sourcePath } from "./standing.js";

export { endpoint } from "./rpc.js";

// Optional additions in 3.18 and 3.19. Remain buildable in a 3.17 checkout.
type ReadExtensions = {
  amendedBy?: { title: string; path: string; status: string }[];
  amendedByCount?: number;
  grounding_at_risk?: { reasons: { source: string; kind: string; detail: string }[] };
};
export type Draft = {
  stance: Stance;
  confidence: Confidence;
  provenance: Provenance;
  validFrom?: string;
  statement: string;
  sources: readonly string[];
};

const invalid = "Incomplete response from Daftari. Refresh before continuing.";
const text = (value: unknown): value is string => typeof value === "string" && !!value.trim();

// Keep the UI on the server's read projection. Never reconstruct consensus,
// infer hidden links or collapse validity, confidence and decay into a score.
function project(
  result: VaultReadResult & ReadExtensions,
  path: string,
  supportsGrounding: boolean,
) {
  const fm = result.frontmatter;
  if (
    result.path !== path ||
    !text(result.version) ||
    !fm ||
    typeof result.content !== "string" ||
    !Array.isArray(fm.sources) ||
    !fm.sources.every((s) => typeof s === "string") ||
    !text(fm.status) ||
    !text(fm.confidence) ||
    (fm.positions != null && !Array.isArray(fm.positions))
  )
    throw new Error(invalid);
  return {
    path,
    version: result.version,
    title: fm.title || path,
    content: result.content,
    status: fm.status,
    collection: fm.collection,
    confidence: fm.confidence,
    provenance: fm.provenance,
    updated: fm.updated,
    ttl: fm.ttl_days,
    sources: fm.sources,
    unverified: result.source_verifiability ?? [],
    supportsGrounding,
    validMetadata: result.validation?.valid === true,
    validity: result.validity,
    decay: result.decay,
    risks: result.grounding_at_risk?.reasons ?? [],
    upstream: result.upstream_staleness,
    contestedInputs: result.contested_inputs ?? null,
    contested: !!result.contested_positions,
    positions: (fm.positions ?? []).filter((p) => p.superseded_by == null),
    ratified: result.ratified_view ?? null,
    tensions: result.contested ?? [],
    tensionCount: result.contestedCount ?? result.contested?.length ?? 0,
    amendments: result.amendedBy ?? [],
    amendmentCount: result.amendedByCount ?? 0,
    retired: ["superseded", "deprecated", "archived"].includes(fm.status) || !!fm.superseded_by,
  };
}

export type DocumentView = ReturnType<typeof project>;
export type Session = Awaited<ReturnType<typeof connect>>;
export type Preview = ReturnType<Session["preview"]>;
export type Submission = Awaited<ReturnType<Preview["submit"]>>;

export async function connect(address: string, token: string, signal: AbortSignal) {
  const call = transport(address, token.trim(), signal);
  const list = await call();
  const advertised = Array.isArray(list.tools) ? list.tools : [];
  const tools = new Set(advertised.map((t) => t?.name));
  const supportsGrounding = !!advertised.find((t) => t?.name === "vault_read")?.outputSchema
    ?.properties?.grounding_at_risk;
  if (!tools.has("vault_search") || !tools.has("vault_read")) {
    throw new Error("The server must advertise vault_search and vault_read.");
  }
  const canAssert = tools.has("vault_assert"); // Availability only. The server checks the grant.
  async function search(input: string): Promise<HybridHit[]> {
    const query = input.trim();
    if (!query) throw new Error("Enter a search term.");
    const { hits } = await call("vault_search", { query, limit: 12 });
    if (
      !Array.isArray(hits) ||
      !hits.every(
        (hit) =>
          text(hit?.path) &&
          typeof hit.title === "string" &&
          text(hit.status) &&
          (hit.snippet == null || typeof hit.snippet === "string"),
      )
    ) {
      throw new Error(invalid);
    }
    return hits;
  }
  // A run is one document review. Sharing it across tabs or search results
  // would let incidental reading become a dependency of a later assertion.
  const reviews = new WeakMap<DocumentView, string>();
  const opened = new Map<string, { version: string; run: string }>();
  async function readForReview(path: string, run_id: string) {
    const raw = await call("vault_read", { path, run_id });
    return project(raw as unknown as VaultReadResult, path, supportsGrounding);
  }
  async function read(path: string, isCurrent: () => boolean = () => true) {
    const run = randomUUID();
    const doc = await readForReview(path, run);
    // A response arriving after navigation never reached the reader. Keep
    // the revision they last saw for any subsequent citation check.
    if (signal.aborted || !isCurrent()) throw new Error("Review cancelled.");
    reviews.set(doc, run);
    opened.set(doc.path, { version: doc.version, run });
    return doc;
  }
  function preview(doc: DocumentView, draft: Draft) {
    const run_id = reviews.get(doc);
    if (!run_id) throw new Error("Review this document again with the current account.");
    if (!canAssert || doc.retired || !doc.validMetadata) {
      throw new Error("Positions are unavailable for this document.");
    }
    if (
      !["assert", "dispute", "qualify"].includes(draft.stance) ||
      !["low", "medium", "high"].includes(draft.confidence) ||
      !text(draft.statement)
    ) {
      throw new Error("Choose a stance and confidence, then explain your position.");
    }
    if (!["direct", "synthesized", "inferred"].includes(draft.provenance)) {
      throw new Error("Choose the basis of your position.");
    }
    if (draft.validFrom) {
      const date = new Date(draft.validFrom);
      if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== draft.validFrom) {
        throw new Error("Enter a valid date or leave it blank.");
      }
    }
    const args = Object.freeze({
      path: doc.path,
      run_id,
      agent: "human:obsidian",
      stance: draft.stance,
      statement: draft.statement.trim(),
      confidence: draft.confidence,
      provenance: draft.provenance,
      ...(draft.validFrom ? { valid_from: draft.validFrom } : {}),
      sources: Object.freeze(draft.sources.map((x) => x.trim()).filter(Boolean)),
    });
    const cited = new Map<string, { version: string; run: string }>();
    const references = args.sources.map((label) => {
      const path = sourcePath(label);
      const seen = path && opened.get(path);
      if (path && seen && path !== doc.path) cited.set(path, seen);
      return { label, version: seen ? seen.version : null };
    });
    const snapshot = JSON.stringify(doc);
    let used = false;
    async function submit() {
      if (used) throw new Error("This preview has already been submitted.");
      used = true;
      // Recheck only previously opened references. Keep each source's run:
      // a personal citation must not replace the document's compiled inputs.
      for (const [path, seen] of cited) {
        if ((await readForReview(path, seen.run)).version !== seen.version) {
          throw reviewRequired(`A cited source changed. Reopen ${path} and review your position.`);
        }
      }
      // vault_assert has no caller-supplied base_version. Recheck the reviewed
      // projection (including evidence that can change outside the file).
      // The remaining read/write interval is not an atomic comparison.
      if (JSON.stringify(await readForReview(args.path, args.run_id)) !== snapshot) {
        throw reviewRequired(
          "The document or its evidence changed. Refresh and review before submitting.",
        );
      }
      const raw = await call("vault_assert", args);
      const result = raw as unknown as AssertResult;
      if (
        result.path !== args.path ||
        !["assert", "staged"].includes(result.action) ||
        !text(result.position?.principal) ||
        (result.action === "staged" && !text(result.staged_id))
      ) {
        throw new Error(
          "Submission unconfirmed. Check your positions and pending proposals before trying again.",
        );
      }
      return {
        action: result.action,
        ...("shadow" in result && result.shadow ? { shadow: true } : {}),
        principal: result.position.principal,
        contested: result.contested,
        committed: result.committed,
        commit: result.commit,
        stagedId: result.staged_id,
        expires: result.expires_at,
        conflicts: !!result.conflicts_with?.length,
        partial: !!result.tension_error,
        replaced: !!result.superseded_position_id,
      };
    }
    return { args, references, submit };
  }
  return { canAssert, read, search, preview };
}
