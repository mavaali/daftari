// Hybrid search: combine FTS5 lexical ranking with sqlite-vec semantic
// ranking.
//
// Both halves are now SQL-native:
//   - The lexical half runs an FTS5 MATCH query over `documents_fts` and
//     reads SQLite's built-in BM25 score.
//   - The vector half runs a KNN query over the sqlite-vec `embeddings_vec`
//     virtual table, joining back to `chunks` to map content hashes onto
//     document paths.
//
// Each ranker still produces raw scores on its own scale, so both are
// min-normalised to [0, 1] (divide by the top score) before being mixed by
// weight. Default weighting is an even 0.5 / 0.5 split.
//
// Vector ranking is best-effort. If the query cannot be embedded (model
// unavailable) or the index holds no embeddings, the search degrades to
// lexical-only and reports vectorUsed: false rather than failing.

import { computeDecay, type DecayState } from "../curation/decay.js";
import type { GroundingAtRisk } from "../curation/grounding.js";
import type { ValidityReport } from "../curation/validity.js";
import { err, ok, type Result } from "../frontmatter/types.js";
import {
  embeddingToBlob,
  getChunksForPath,
  getDocument,
  getDocumentsByPaths,
  type IndexDb,
} from "../storage/index-db.js";
import { SEARCH_TUNING_DEFAULTS } from "../utils/config.js";
import type { AmendedByEntry } from "./amended-by.js";
import { buildMatchQuery, tokenize } from "./bm25.js";
import type { ContestedTension } from "./contested.js";
import type { CurrentSource } from "./current-source.js";
import {
  type CompiledFieldFilter,
  compileFieldFilterCandidateSql,
  compileFieldFilterSql,
} from "./field-filters.js";
import type { ValidAtSource } from "./valid-at-source.js";
import { embedQuery, getProvider, meanEmbedding } from "./vector.js";

export interface HybridWeights {
  bm25: number;
  vector: number;
}

// Fusion default: 0.8/0.2, measured (2026-08-18 weight sweep on the frozen
// corpus): the recall-vs-weight curve is an inverted U with a broad 0.7-0.9
// plateau beating both the historical 0.5/0.5 (the worst measured vector-on
// setting) and pure lexical at most budgets — the vector arm earns its keep
// as a tiebreaker, not a co-ranker. `search.weights` in config.yaml
// overrides per vault, applied at startup like the other retrieval knobs;
// callers can still pass per-query weights.
let defaultWeights: HybridWeights = { ...SEARCH_TUNING_DEFAULTS.weights };

export function setDefaultWeights(w: HybridWeights): void {
  defaultWeights = { ...w };
}

export function getDefaultWeights(): HybridWeights {
  return defaultWeights;
}

export interface HybridHit {
  path: string;
  // #297: which vault served the hit — a federation mount alias, or "local"
  // for the canonical vault. Set by the tool handler; for a mount hit `path`
  // is the addressable `alias:relPath` form (the round-trip property).
  vault?: string;
  title: string;
  collection: string;
  status: string;
  score: number;
  bm25Score: number;
  vectorScore: number;
  snippet: string;
  decay: DecayState | null;
  // Valid time, evaluated against the caller's `valid_at`. Absent unless
  // `valid_at` was supplied; null when the document authors no interval.
  // Tool handler, not ranker — NEVER a score input: whether a fact held on a
  // date is a filter, not a relevance signal.
  validity?: ValidityReport | null;
  // The chain member whose interval covers `valid_at`, when this hit's does
  // not. Tool handler, not ranker.
  validAtSource?: ValidAtSource;
  currentSource?: CurrentSource; // populated by the tool handler, not the ranker
  // #643: visible documents declaring they amend this one, capped at 3. Tool
  // handler, not ranker; an amended hit is still current as written, so this
  // never feeds the score or the suppression pass.
  amendedBy?: AmendedByEntry[];
  amendedByCount?: number; // TOTAL visible amenders (may exceed the cap)
  contested?: ContestedTension[]; // unresolved tensions, capped at 3 — tool handler, not ranker
  contestedCount?: number; // TOTAL visible tensions (may exceed the cap)
  // #234: set when the doc has pending-broken compiled upstream edges the
  // caller can READ at serve time. Coarse by design (a bucket, never an
  // exact count); the incident classification is never derived from units
  // outside the caller's read scope — those contribute only to the generic
  // hiddenPendingUpstream bucket below, mirroring vault_read's visible /
  // hidden_pending split (#217). Absent = none. Tool handler, not ranker.
  pendingBrokenUpstream?: "some" | "many";
  // No unique read revision for these visible inputs. This is uncertainty,
  // separate from an observed change or a missing source.
  pendingUncheckedUpstream?: "some" | "many";
  // #234: pending changes (any class, severity withheld) on compiled
  // upstream edges to units the caller cannot read. Absent = none.
  hiddenPendingUpstream?: "some" | "many";
  // Coarse bucket of VISIBLE upstream inputs the caller can no longer verify
  // (deleted, or evicted from a readable collection). Never an exact count (#217/#416).
  unverifiableUpstream?: "some" | "many";
  // #8 structural decay, coarse per-hit booleans (linker names live on
  // vault_read's structural field, not here). Computed from the caller's
  // vantage — hidden linkers neither count nor leak. Absent = healthy.
  // Tool handler, not ranker.
  orphan?: boolean;
  retiredStillLinked?: boolean;
  // nlzr: a cited vault source one hop up is contested, expired, superseded,
  // or retracted — tool handler, not ranker; absent when nothing is at risk.
  groundingAtRisk?: GroundingAtRisk;
  viaCoverage?: boolean; // true when added by the coverage pass, not the ranker
  coverageReason?: "edge" | "entity-window"; // why it was added (stage 1 sets entity-window)
  // off.1/MAV-154: set when the graph-expansion pass injected this hit (not the
  // ranker, not the coverage pass). `seed` is the ranked doc it was reached from;
  // `edgeType` is which edge kind bridged them. Distinct signal from viaCoverage/
  // coverageReason — an edge-injected hit sets viaEdge and NO coverageReason.
  viaEdge?: { seed: string; edgeType: "derives_from" | "tension" };
  // MAV-161 supersession suppression (src/search/suppression.ts). Both are
  // set by the tool handler's post-pass, never the ranker.
  viaForeground?: boolean; // a current head pulled into the stale doc's rank slot
  demoted?: "superseded"; // moved to the tail: a readable current head exists
}

// #3: one entry of the agent-as-judge rerank pool. A compact judging record
// — identity, the fused rank and its component scores, and the ranker's
// snippet — deliberately WITHOUT the enrichment joins the served hits get
// (contested/structural/staleness): the pool exists to be judged against the
// query, and the agent reads any candidate it promotes via vault_read anyway.
export interface RerankCandidate {
  rank: number; // 1-based position in the fused ranking
  path: string;
  title: string;
  collection: string;
  status: string;
  score: number;
  bm25Score: number;
  vectorScore: number;
  snippet: string;
}

export interface HybridSearchResult {
  query: string;
  count: number;
  vectorUsed: boolean;
  weights: HybridWeights;
  hits: HybridHit[];
  // #3: present only when the caller opted in via rerank_candidates. The
  // CALLING AGENT is the reranker — the server prepares the pool and the
  // protocol, it never calls a model (the same agent-as-judge division the
  // tier-2 protocol settled). Tool handler, not ranker.
  rerank?: { instructions: string; candidates: RerankCandidate[] };
}

const SNIPPET_RADIUS = 140;

// How many KNN neighbours to ask sqlite-vec for. The vec table is per-chunk,
// not per-document, so this is the chunk fan-out we will then collapse to
// best-per-document. A multiple of the user-facing limit keeps the hybrid
// fusion honest — if we only fetched `limit` chunks we'd risk every one
// belonging to the same document and starving the rest of the candidate set.
// Default 256, measured (MAV-159 sweep): recall is monotone in K and
// saturates at 256 with distractor load flat, so the fan-out captures the
// ceiling at negligible KNN cost. `search.vec_knn_k` in config.yaml
// overrides, applied at startup like setProvider. Config validation owns
// the bounds; this setter stays dumb.
let vecKnnK = SEARCH_TUNING_DEFAULTS.vecKnnK;

export function setVecKnnK(k: number): void {
  vecKnnK = k;
}

export function getVecKnnK(): number {
  return vecKnnK;
}

// Pulls a readable excerpt from a document body, centred on the earliest
// occurrence of any query term. Falls back to the document head when no term
// is found (e.g. a purely semantic match).
function makeSnippet(content: string, queryTokens: string[]): string {
  const collapsed = content.replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) return "";
  const lower = collapsed.toLowerCase();

  let hitAt = -1;
  for (const term of queryTokens) {
    const at = lower.indexOf(term);
    if (at !== -1 && (hitAt === -1 || at < hitAt)) hitAt = at;
  }

  if (hitAt === -1) {
    return collapsed.length > SNIPPET_RADIUS * 2
      ? `${collapsed.slice(0, SNIPPET_RADIUS * 2)}…`
      : collapsed;
  }

  const start = Math.max(0, hitAt - SNIPPET_RADIUS);
  const end = Math.min(collapsed.length, hitAt + SNIPPET_RADIUS);
  let snippet = collapsed.slice(start, end);
  if (start > 0) snippet = `…${snippet}`;
  if (end < collapsed.length) snippet = `${snippet}…`;
  return snippet;
}

// Divides every score by the largest so the top hit becomes 1.0. An empty or
// all-zero map normalises to all zeros.
function normalize(scores: Map<string, number>): Map<string, number> {
  let max = 0;
  for (const v of scores.values()) if (v > max) max = v;
  if (max === 0) return new Map([...scores].map(([k]) => [k, 0]));
  return new Map([...scores].map(([k, v]) => [k, v / max]));
}

// Wraps a prefix-OR'd FTS match string in an FTS5 column filter (e.g. "{title tags}"). Null query → null.
function columnRestrict(matchQuery: string | null, columns: string): string | null {
  return matchQuery === null ? null : `${columns} : (${matchQuery})`;
}

// Band boundary for the chunk-mode tiered lexical combine. Documents with any
// chunk-body match occupy the upper band (0.5, 1]; documents matched only via
// title/tags occupy the lower band (0, 0.5]. A body match therefore always
// outranks a title-only match by construction — no tunable weight. (Any split
// in (0,1) gives the same strict ordering; 0.5 is the natural midpoint.)
const TIER_SPLIT = 0.5;

// Tiered combine of two normalized lexical signals. chunkNorm (body) is primary:
// its docs land in the upper band, ordered by body score. titleTagNorm docs that
// are NOT already body-matched land in the lower band, ordered by title/tag score
// — a strict fallback that surfaces docs the body ranker missed (the native
// title/tag case) without ever displacing a real body match (the RB case).
// Both inputs are normalized to (0,1] (no zeros) by the callers, so upper band
// is strictly >0.5 and lower band is <=0.5: strict, tie-free separation. The
// `> 0` guards make that precondition self-enforcing rather than relying on the
// upstream invariant — a non-positive score never creates a band entry (so it
// can't floor a body match to exactly 0.5 and tie a title-only match).
function tieredLexical(
  chunkNorm: Map<string, number>,
  titleTagNorm: Map<string, number>,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const [p, c] of chunkNorm) if (c > 0) out.set(p, TIER_SPLIT + (1 - TIER_SPLIT) * c);
  for (const [p, t] of titleTagNorm) {
    if (out.has(p) || t <= 0) continue; // already body-matched, or no real title/tag signal
    out.set(p, TIER_SPLIT * t);
  }
  return out;
}

// Runs an FTS5 MATCH against `documents_fts` and returns a path → score
// map. The FTS5 `bm25()` function is INVERSE (smaller = better, can be
// negative for strong hits), so we flip the sign to `larger = better` and
// then normalise the largest to 1.0 in the caller. A null query (no usable
// tokens after sanitization) returns an empty map.
function ftsRanking(
  db: IndexDb,
  query: string | null,
  filters: CompiledFieldFilter[] = [],
): Map<string, number> {
  if (query === null) return new Map();
  const compiled = compileFieldFilterSql(filters, "d.path");
  const filterSql = compiled.sql.length > 0 ? ` AND ${compiled.sql}` : "";
  const rows = db
    .prepare(
      `SELECT d.path AS path, -bm25(documents_fts) AS score
         FROM documents_fts
         JOIN documents AS d ON d.rowid = documents_fts.rowid
        WHERE documents_fts MATCH ?${filterSql}
        ORDER BY bm25(documents_fts)`,
    )
    .all(query, ...compiled.params) as { path: string; score: number }[];
  const result = new Map<string, number>();
  for (const r of rows) {
    // Some rows may produce a negative flipped score if FTS5 returned a
    // positive bm25 (rare with prefix matches); shift to ensure the
    // normalize step sees only non-negative values.
    if (r.score > 0) result.set(r.path, r.score);
  }
  return result;
}

// Runs a KNN query against the sqlite-vec `embeddings_vec` mirror, joins
// against `chunks` to map content hashes onto document paths, and returns a
// path → best-similarity map. sqlite-vec returns a cosine *distance*
// (smaller = closer), so similarity is `1 - distance` clamped to [0, 1].
// We keep each document's best-matching chunk.
// `readableCollections` constrains the scan to the caller's readable
// collections *inside* the KNN (spec 2026-07-26 fusion, Decision 3). Without
// it the scan spends its K budget vault-wide and the tool handler's
// post-filter can reduce a restricted role's vector half to nothing — the
// starvation bug. Undefined means unfiltered (operator CLI, no access
// context); an EMPTY array means "reads nothing", which is a legitimate
// verdict for the deny-all guest and must not be confused with unfiltered.
//
// This is still omission, not redaction: unreadable documents never enter the
// candidate set, no remainder is computed or reported, and the result is
// shaped exactly as it would be in a vault where those collections do not
// exist (2026-07-14 spec).
function vecRanking(
  db: IndexDb,
  queryEmbedding: Float32Array,
  modelId: string,
  readableCollections?: string[],
): Map<string, number> {
  const queryBlob = embeddingToBlob(queryEmbedding);
  if (readableCollections !== undefined && readableCollections.length === 0) return new Map();
  const collectionFilter =
    readableCollections === undefined
      ? ""
      : ` AND v.collection IN (${readableCollections.map(() => "?").join(",")})`;
  const rows = db
    .prepare(
      `SELECT c.path AS path, v.distance AS distance
         FROM embeddings_vec AS v
         JOIN chunks AS c ON c.content_hash = v.content_hash
        WHERE v.embedding MATCH ?
          AND v.model = ?
          AND v.k = ?${collectionFilter}
        ORDER BY v.distance`,
    )
    .all(queryBlob, modelId, vecKnnK, ...(readableCollections ?? [])) as {
    path: string;
    distance: number;
  }[];
  const result = new Map<string, number>();
  for (const r of rows) {
    const sim = Math.max(0, 1 - r.distance);
    const prev = result.get(r.path) ?? -Infinity;
    if (sim > prev) result.set(r.path, sim);
  }
  return result;
}

function exactFilteredVecRanking(
  db: IndexDb,
  queryEmbedding: Float32Array,
  modelId: string,
  filters: CompiledFieldFilter[],
  readableCollections?: string[],
): Map<string, number> {
  if (readableCollections !== undefined && readableCollections.length === 0) return new Map();
  const compiled = compileFieldFilterCandidateSql(filters);
  const collectionSql =
    readableCollections === undefined
      ? ""
      : ` AND d.collection IN (${readableCollections.map(() => "?").join(",")})`;
  const rows = db
    .prepare(
      `WITH eligible AS MATERIALIZED (${compiled.sql})
       SELECT c.path AS path,
              MIN(vec_distance_cosine(e.embedding, ?)) AS distance
         FROM eligible AS eligible
         JOIN documents AS d ON d.path = eligible.path
         JOIN chunks AS c ON c.path = d.path
         JOIN embeddings AS e ON e.content_hash = c.content_hash
        WHERE e.model = ?${collectionSql}
        GROUP BY c.path
        ORDER BY distance, c.path`,
    )
    .all(
      ...compiled.params,
      embeddingToBlob(queryEmbedding),
      modelId,
      ...(readableCollections ?? []),
    ) as { path: string; distance: number }[];
  const result = new Map<string, number>();
  for (const row of rows) result.set(row.path, Math.max(0, 1 - row.distance));
  return result;
}

// snippet() excerpt budget, in tokens. ~48 stemmed tokens lands near the
// ~280 chars the JS fallback (SNIPPET_RADIUS * 2) produces, so lexical and
// fallback snippets read at comparable length.
const FTS_SNIPPET_TOKENS = 48;

// Chunk-level lexical ranking. Runs an FTS5 MATCH over `chunks_fts` (one row
// per chunk), reads the inverse bm25 (flip to larger=better), joins back to
// `chunks` on rowid to map onto document paths, and collapses to each
// document's BEST chunk score (max) — mirroring vecRanking's best-per-doc.
// A relevant topic's own chunk scores high even when its whole document is
// long and multi-topic. Null query (no usable tokens) returns empty maps.
//
// The same pass captures each document's excerpt via FTS5 snippet() from its
// best-scoring chunk (#108): the inverted index centres the excerpt on the
// actual match — stemmed variants included, which the JS fallback's literal
// indexOf cannot see — and no full body is scanned in JS. snippet() is
// legal here because chunks_fts is EXTERNAL-CONTENT (content='chunks') with
// a matching column name; documents_fts declares content_body over a base
// column named content, so the document-granularity path deliberately keeps
// the JS fallback instead of a schema migration.
function chunkFtsRanking(
  db: IndexDb,
  query: string | null,
  filters: CompiledFieldFilter[] = [],
): { scores: Map<string, number>; snippets: Map<string, string> } {
  if (query === null) return { scores: new Map(), snippets: new Map() };
  const compiled = compileFieldFilterSql(filters, "c.path");
  const filterSql = compiled.sql.length > 0 ? ` AND ${compiled.sql}` : "";
  const rows = db
    .prepare(
      `SELECT c.path AS path, chunks_fts.rowid AS crowid, -bm25(chunks_fts) AS score
         FROM chunks_fts
         JOIN chunks AS c ON c.rowid = chunks_fts.rowid
        WHERE chunks_fts MATCH ?${filterSql}
        ORDER BY bm25(chunks_fts)`,
    )
    .all(query, ...compiled.params) as { path: string; crowid: number; score: number }[];
  const scores = new Map<string, number>();
  // The winning chunk's FTS rowid per path — the snippet pass below is
  // restricted to exactly these rows, so snippet()'s tokenize/format cost is
  // paid once per DOCUMENT, not once per matched chunk. (A ROW_NUMBER()
  // window subquery would not help here: the projected snippet() is still
  // evaluated per inner row before the window filter, and FTS5 auxiliary
  // functions cannot move outside the MATCH cursor.)
  const winners = new Map<string, number>();
  for (const r of rows) {
    // Some rows may produce a non-positive flipped score if FTS5 returned a
    // positive bm25 (rare with prefix matches); drop them so the normalize
    // step sees only positive values.
    // Note: BM25 scores here are computed over the CHUNK corpus (avgdl =
    // average chunk length), a different normalization base than ftsRanking's
    // document corpus. The two rankers are never mixed in the same call —
    // rankDocuments routes to exactly one based on lexicalGranularity — so
    // their raw scores are never directly compared.
    if (r.score <= 0) continue;
    const prev = scores.get(r.path) ?? -Infinity;
    if (r.score > prev) {
      scores.set(r.path, r.score);
      // Keying on the max KEPT score guarantees the snippet always comes
      // from the same chunk the document's score does.
      winners.set(r.path, r.crowid);
    }
  }

  const snippets = new Map<string, string>();
  if (winners.size > 0) {
    const ids = [...winners.values()];
    const placeholders = ids.map(() => "?").join(",");
    const snips = db
      .prepare(
        `SELECT c.path AS path, snippet(chunks_fts, 0, '', '', '…', ?) AS snip
           FROM chunks_fts
           JOIN chunks AS c ON c.rowid = chunks_fts.rowid
          WHERE chunks_fts MATCH ? AND chunks_fts.rowid IN (${placeholders})`,
      )
      .all(FTS_SNIPPET_TOKENS, query, ...ids) as { path: string; snip: string }[];
    for (const s of snips) {
      const collapsed = s.snip.replace(/\s+/g, " ").trim();
      if (collapsed.length > 0) snippets.set(s.path, collapsed);
    }
  }
  return { scores, snippets };
}

interface RankOptions {
  weights: HybridWeights;
  limit: number;
  excludePath?: string;
  lexicalGranularity: "document" | "chunk";
  // Readable-collection allow-list pushed into the KNN scan; see vecRanking.
  readableCollections?: string[];
  filters?: CompiledFieldFilter[];
}

// Core ranker shared by query search and related-document search.
// `matchQuery` is the FTS5 MATCH string (already prefix-OR'd, or null);
// `queryEmbedding` (when present) drives sqlite-vec KNN against every
// indexed chunk, keeping each document's best-matching chunk.
// `queryTokensForSnippet` is used purely to centre snippets on the first
// matching term — it doesn't drive ranking.
function rankDocuments(
  db: IndexDb,
  matchQuery: string | null,
  queryEmbedding: Float32Array | null,
  queryTokensForSnippet: string[],
  opts: RankOptions,
): { hits: HybridHit[]; vectorUsed: boolean } {
  let bm25Norm: Map<string, number>;
  // Best-chunk excerpts from the lexical pass (#108); empty for the
  // document-granularity path, whose hits fall back to the JS scan.
  let lexicalSnippets = new Map<string, string>();
  const filters = opts.filters ?? [];
  if (opts.lexicalGranularity === "chunk") {
    // Body granularity (the dilution fix) TIERED with a clean title/tag signal
    // (the native-shape fix). Each is normalized to its own max to reconcile the
    // two FTS score scales; tieredLexical then ranks every body match above every
    // title-only match. The title/tag signal reuses ftsRanking with a column-
    // restricted query so it scores title+tags only (no body dilution).
    const chunkRanked = chunkFtsRanking(db, matchQuery, filters);
    lexicalSnippets = chunkRanked.snippets;
    const chunkNorm = normalize(chunkRanked.scores);
    const titleTagNorm = normalize(
      ftsRanking(db, columnRestrict(matchQuery, "{title tags}"), filters),
    );
    bm25Norm = tieredLexical(chunkNorm, titleTagNorm);
  } else {
    bm25Norm = normalize(ftsRanking(db, matchQuery, filters));
  }

  let vectorRaw = new Map<string, number>();
  let vectorUsed = false;
  if (queryEmbedding) {
    const provider = getProvider();
    vectorRaw =
      filters.length > 0
        ? exactFilteredVecRanking(
            db,
            queryEmbedding,
            provider.id,
            filters,
            opts.readableCollections,
          )
        : vecRanking(db, queryEmbedding, provider.id, opts.readableCollections);
    if (vectorRaw.size > 0) vectorUsed = true;
  }
  const vectorNorm = normalize(vectorRaw);

  // With no usable vector signal, lexical ranking carries the full weight.
  const weights: HybridWeights = vectorUsed ? opts.weights : { bm25: 1, vector: 0 };

  const candidates = new Set<string>([...bm25Norm.keys(), ...vectorNorm.keys()]);

  // Fetch full rows for ONLY the candidate paths — not the whole vault. The
  // FTS + vector rankers above have already collapsed the vault to a small set
  // (typically < 100), so the expensive full-row read (content blob + JSON
  // tag/token parse in rowToDocument) is scoped to that set instead of running
  // O(vault) on every query. The related-search source path is excluded from
  // the fetch — the loop below skips it anyway, so its row is never needed.
  const fetchPaths = [...candidates].filter((path) => path !== opts.excludePath);
  const byPath = new Map(getDocumentsByPaths(db, fetchPaths).map((d) => [d.path, d]));

  const hits: HybridHit[] = [];
  for (const path of candidates) {
    if (path === opts.excludePath) continue;
    const doc = byPath.get(path);
    if (!doc) continue;
    const bm25Score = bm25Norm.get(path) ?? 0;
    const vectorScore = vectorNorm.get(path) ?? 0;
    const score = weights.bm25 * bm25Score + weights.vector * vectorScore;
    if (score <= 0) continue;
    hits.push({
      path,
      title: doc.title,
      collection: doc.collection,
      status: doc.status,
      score,
      bm25Score,
      vectorScore,
      // FTS5's excerpt for lexical hits (#108); the JS body scan remains the
      // fallback for vector-only and title/tag-only hits, which have no
      // matched body chunk to centre on.
      snippet: lexicalSnippets.get(path) ?? makeSnippet(doc.content, queryTokensForSnippet),
      decay: computeDecay({
        status: doc.status,
        confidence: doc.confidence,
        updated: doc.updated,
        created: doc.created,
        ttl_days: doc.ttlDays,
        superseded_by: doc.supersededBy,
      }),
    });
  }

  hits.sort((a, b) => b.score - a.score);
  return { hits: hits.slice(0, opts.limit), vectorUsed };
}

export interface HybridSearchOptions {
  weights?: HybridWeights;
  limit?: number;
  lexicalGranularity?: "document" | "chunk";
  // When true, return EVERY ranked candidate instead of just the top `limit`.
  // An RBAC-filtering caller sets this so it can drop restricted-collection
  // hits and THEN slice to its user-facing `limit` — otherwise restricted docs
  // occupying the top-`limit` slots would shrink the permitted set below
  // `limit` (results are ranked, then sliced, before the tool handler runs
  // canRead). The extra candidates cost nothing to materialize: rankDocuments
  // already builds a hit (snippet included) for every candidate before slicing.
  overFetch?: boolean;
  // Collections the caller may read. Pushed into the vector KNN so a
  // restricted role's K budget is spent on chunks it can actually read
  // (spec 2026-07-26 fusion, Decision 3). Undefined = unfiltered, as today;
  // the tool handler's post-rank canRead filter remains the authorization
  // boundary either way, and still covers the lexical half.
  readableCollections?: string[];
  filters?: CompiledFieldFilter[];
}

// Ranks vault documents against a free-text query.
export async function hybridSearch(
  db: IndexDb,
  query: string,
  options: HybridSearchOptions = {},
): Promise<Result<HybridSearchResult, Error>> {
  const weights = options.weights ?? getDefaultWeights();
  const limit = options.limit ?? 10;
  // Default flipped to "chunk" in v1.29.0: chunk-level BM25 recovers the
  // multi-topic-document dilution gap (RB recall + SQuAD retrieval) and produces
  // better end-to-end answers where it out-retrieves document, with no regression
  // where it doesn't (docs/superpowers/results/2026-06-24-chunk-bm25-answer-quality.md).
  // Title/tag-safe via the tiered combine (#157). Callers opt back with "document".
  const lexicalGranularity = options.lexicalGranularity ?? "chunk";
  // Over-fetch returns all ranked candidates so an RBAC caller can filter then
  // slice; the plain path keeps the top-`limit` contract other callers rely on.
  const rankLimit = options.overFetch ? Number.POSITIVE_INFINITY : limit;
  const matchQuery = buildMatchQuery(query);
  const snippetTokens = tokenize(query);

  // Skip embedding when vector weight is zero — avoids vectorUsed:true being
  // reported for a pure-lexical call, which would misrepresent the ranking mode.
  let queryEmbedding: Float32Array | null = null;
  if (weights.vector > 0) {
    const embedResult = await embedQuery(query);
    queryEmbedding = embedResult.ok ? embedResult.value : null;
  }

  const { hits, vectorUsed } = rankDocuments(db, matchQuery, queryEmbedding, snippetTokens, {
    weights,
    limit: rankLimit,
    excludePath: undefined,
    lexicalGranularity,
    readableCollections: options.readableCollections,
    filters: options.filters,
  });

  return ok({
    query,
    count: hits.length,
    vectorUsed,
    weights: vectorUsed ? weights : { bm25: 1, vector: 0 },
    hits,
  });
}

export interface FilterOnlySearchOptions {
  limit?: number;
  readableCollections?: string[];
  // Push valid_only into SQL before LIMIT. This keeps broad structured
  // filters bounded without shrinking the page when newer expired/not-yet
  // documents sort ahead of in-window ones. Inverted intervals remain
  // unknown (and therefore included), matching computeValidity.
  validOnlyAt?: string;
}

export function filterOnlySearch(
  db: IndexDb,
  filters: CompiledFieldFilter[],
  options: FilterOnlySearchOptions = {},
): HybridSearchResult {
  if (filters.length === 0) {
    return { query: "", count: 0, vectorUsed: false, weights: { bm25: 1, vector: 0 }, hits: [] };
  }
  if (options.readableCollections !== undefined && options.readableCollections.length === 0) {
    return { query: "", count: 0, vectorUsed: false, weights: { bm25: 1, vector: 0 }, hits: [] };
  }
  const compiled = compileFieldFilterCandidateSql(filters);
  const collectionSql =
    options.readableCollections === undefined
      ? ""
      : ` AND d.collection IN (${options.readableCollections.map(() => "?").join(",")})`;
  const validitySql = options.validOnlyAt
    ? ` AND (
          (d.valid_from IS NOT NULL AND d.valid_until IS NOT NULL AND d.valid_until <= d.valid_from)
          OR (
            (d.valid_from IS NULL OR d.valid_from <= ?)
            AND (d.valid_until IS NULL OR d.valid_until > ?)
          )
        )`
    : "";
  const limit = options.limit ?? 10;
  const params: Array<string | number> = [
    ...compiled.params,
    ...(options.validOnlyAt ? [options.validOnlyAt, options.validOnlyAt] : []),
    ...(options.readableCollections ?? []),
    limit,
  ];
  const paths = db
    .prepare(
      `WITH eligible AS MATERIALIZED (${compiled.sql})
       SELECT d.path AS path
         FROM eligible AS eligible
         JOIN documents AS d ON d.path = eligible.path
        WHERE 1 = 1${validitySql}${collectionSql}
        ORDER BY d.updated DESC, d.path ASC
        LIMIT ?`,
    )
    .all(...params) as { path: string }[];
  const documents = new Map(
    getDocumentsByPaths(
      db,
      paths.map((row) => row.path),
    ).map((document) => [document.path, document]),
  );
  const hits: HybridHit[] = [];
  for (const { path } of paths) {
    const doc = documents.get(path);
    if (!doc) continue;
    hits.push({
      path,
      title: doc.title,
      collection: doc.collection,
      status: doc.status,
      score: 0,
      bm25Score: 0,
      vectorScore: 0,
      snippet: makeSnippet(doc.content, []),
      decay: computeDecay({
        status: doc.status,
        confidence: doc.confidence,
        updated: doc.updated,
        created: doc.created,
        ttl_days: doc.ttlDays,
        superseded_by: doc.supersededBy,
      }),
    });
  }
  return {
    query: "",
    count: hits.length,
    vectorUsed: false,
    weights: { bm25: 1, vector: 0 },
    hits,
  };
}

export interface RelatedSearchResult {
  path: string;
  count: number;
  vectorUsed: boolean;
  weights: HybridWeights;
  hits: HybridHit[];
}

// The seed representation a related search ranks against: the source
// document's stored token list and the mean of its chunk embeddings. Split
// out of relatedSearch (#297) so a seed extracted from one vault's index can
// rank candidates in ANOTHER vault's index — coherent across vaults because
// one embedding provider serves the whole process (spec Decision 3).
export interface RelatedSeed {
  tokens: string[];
  queryEmbedding: Float32Array | null;
}

// Extracts the seed representation for `path` from `db`, or an error when the
// document is not indexed there. Needs no embedding model — it reuses vectors
// already stored in the index.
export function extractRelatedSeed(db: IndexDb, path: string): Result<RelatedSeed, Error> {
  const doc = getDocument(db, path);
  if (!doc) {
    return err(new Error(`document not indexed: ${path} (try vault_reindex)`));
  }
  const provider = getProvider();
  const chunkVectors = getChunksForPath(db, path, provider.id, provider.dim)
    .map((c) => c.embedding)
    .filter((e): e is Float32Array => e !== null);
  return ok({ tokens: doc.tokens, queryEmbedding: meanEmbedding(chunkVectors) });
}

// Ranks one index's documents against an already-extracted seed.
// `excludePath` drops the seed itself in its home vault; pass null when
// ranking a vault that cannot contain the seed.
export function relatedSearchFromSeed(
  db: IndexDb,
  seed: RelatedSeed,
  excludePath: string | null,
  options: HybridSearchOptions = {},
): { hits: HybridHit[]; vectorUsed: boolean } {
  const weights = options.weights ?? getDefaultWeights();
  const limit = options.limit ?? 10;
  const rankLimit = options.overFetch ? Number.POSITIVE_INFINITY : limit;

  // Build the FTS5 match string from the source document's stored token
  // list (title + tags + body, tokenized at index time). Cap the token
  // count: a long document's full token list produces a MATCH string that
  // is mostly noise and forces FTS5 to do enormous work. The most
  // informative terms are typically the rarer ones, but since we don't
  // have IDF readily available here we use a simple truncate to the first
  // N unique tokens — title + early body — which is the same heuristic the
  // hand-rolled BM25 implicitly used.
  const sourceTokens = [...new Set(seed.tokens)].slice(0, 64);
  const matchQuery =
    sourceTokens.length === 0 ? null : sourceTokens.map((t) => `${t}*`).join(" OR ");

  return rankDocuments(db, matchQuery, seed.queryEmbedding, seed.tokens, {
    weights,
    limit: rankLimit,
    ...(excludePath === null ? {} : { excludePath }),
    lexicalGranularity: "document",
    readableCollections: options.readableCollections,
  });
}

// Finds documents related to an already-indexed document. The source document
// itself is the query: its tokens drive an FTS5 MATCH for lexical
// similarity, and the mean of its chunk embeddings drives semantic
// similarity via sqlite-vec. The source is excluded from its own results.
// Needs no embedding model — it reuses vectors already stored in the index.
export function relatedSearch(
  db: IndexDb,
  path: string,
  options: HybridSearchOptions = {},
): Result<RelatedSearchResult, Error> {
  const weights = options.weights ?? getDefaultWeights();
  const seed = extractRelatedSeed(db, path);
  if (!seed.ok) return seed;

  const { hits, vectorUsed } = relatedSearchFromSeed(db, seed.value, path, options);

  return ok({
    path,
    count: hits.length,
    vectorUsed,
    weights: vectorUsed ? weights : { bm25: 1, vector: 0 },
    hits,
  });
}
