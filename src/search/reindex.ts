// Rebuilds the SQLite search index from the markdown files on disk.
//
// Publish rows and their staged file versions together. Rebuilds and
// single-document updates may overlap, including during slow embeddings.

// Embedding is content-addressed: each chunk's text is hashed (sha256), and
// the embeddings table is keyed by (content_hash, model). A reindex hashes
// every chunk, asks the cache which (hash, model) pairs already exist, and
// only embeds the misses. Edits to one file re-embed that file's changed
// chunks; renames, moved paragraphs, and identical text in two files all
// hit the cache and embed zero. Orphaned cache rows (chunks that no longer
// reference them) are reaped at the end of the pass.
//
// If the model is unavailable the documents (and their BM25 tokens) still
// index; chunks are written with their content_hash but no embedding row is
// inserted, so the join in vector.ts comes back null and search degrades to
// lexical-only.

import { resolve } from "node:path";
import { rebuildEdgesIndex } from "../curation/edges.js";
import { missingGovernanceJournalsWarning } from "../curation/governance-journals.js";
import { hasLocalSourceRef, outgoingEdges } from "../curation/source-refs.js";
import { rebuildStagedActionsIndex } from "../curation/staged-actions.js";
import { buildPathIndexes, extractLinks } from "../curation/vault-docs.js";
import { parseDocument } from "../frontmatter/parser.js";
import { validateFrontmatter } from "../frontmatter/schema.js";
import { err, ok, type Result } from "../frontmatter/types.js";
import {
  allDocumentPaths,
  blobToEmbedding,
  type ChunkRowInput,
  clearEmbeddingsVec,
  clearIndex,
  type DocEdge,
  deleteDocument,
  documentCount,
  existingEmbeddingHashes,
  gcOrphanedEmbeddings,
  getEmbeddingBlob,
  getMeta,
  hasEmbeddingVec,
  type IndexDb,
  type IndexedDocument,
  type IndexedFieldValue,
  insertChunkRow,
  insertDocument,
  insertEmbedding,
  insertEmbeddingVec,
  openIndexDb,
  pruneStaleVecRows,
  replaceDocAmends,
  replaceDocLinks,
  replaceDocumentFields,
  setMeta,
} from "../storage/index-db.js";
import { collectionOfPath, listFiles, matchesIgnoreList } from "../storage/local.js";
import { mapWithConcurrency } from "../utils/concurrency.js";
import {
  type DaftariConfig,
  type IndexedFieldDeclaration,
  loadConfig,
  MAX_INDEXED_FIELD_TEXT_BYTES,
} from "../utils/config.js";
import { normalizeIsoDate } from "../utils/dates.js";
import { sha256Hex } from "../utils/hash.js";
import { tokenize } from "./bm25.js";
import { type FileVersion, readSnapshot, stampMatches, UNREADABLE_PREFIX } from "./file-version.js";
import { embedForIndex } from "./index-embeddings.js";
import { chunkText, getProvider } from "./vector.js";

// Opens the index DB with the active embedding provider's dim, so the
// sqlite-vec virtual table is created (or rebuilt) at the right
// dimensionality. Every reindex / index-document path opens the DB this
// way; a caller that doesn't care about vectors (a freshness probe,
// say) can fall back to `openIndexDb(vault)` which uses a default dim.
function openIndexForActiveProvider(vaultRoot: string) {
  return openIndexDb(vaultRoot, getProvider().dim);
}

// Repopulates the sqlite-vec mirror from the durable `embeddings` cache
// for the given model. Called at the end of every full reindex so the vec
// table always reflects the current vault. The previous mirror contents
// are dropped wholesale — simpler and faster than a diff for the sizes
// this index reaches in practice.
function rebuildEmbeddingsVec(db: IndexDb, modelId: string): void {
  const rebuild = db.transaction(() => {
    clearEmbeddingsVec(db);
    // One row per (content_hash, collection): the vec table's `collection`
    // partition key lets the KNN scan filter to the caller's readable
    // collections inside the scan. DISTINCT because a hash may appear in
    // several chunks of the same document — that is one vec row, not many —
    // while the same hash in two COLLECTIONS is genuinely two rows.
    const rows = db
      .prepare(
        `SELECT DISTINCT e.content_hash AS content_hash,
                         d.collection   AS collection,
                         e.embedding    AS embedding
           FROM embeddings AS e
           JOIN chunks     AS c ON c.content_hash = e.content_hash
           JOIN documents  AS d ON d.path = c.path
          WHERE e.model = ?`,
      )
      .all(modelId) as { content_hash: string; collection: string; embedding: Buffer }[];
    const insert = db.prepare(
      "INSERT INTO embeddings_vec(content_hash, model, collection, embedding) VALUES (?, ?, ?, ?)",
    );
    for (const row of rows) {
      insert.run(row.content_hash, modelId, row.collection, row.embedding);
    }
  });
  rebuild();
}

// The cached vector for a hash, as a Float32Array, or null when the durable
// cache has no row for this model. Used by the incremental path to mirror a
// cache-hit chunk into a collection whose vec row does not exist yet.
function readCachedVector(db: IndexDb, hash: string, modelId: string): Float32Array | null {
  const blob = getEmbeddingBlob(db, hash, modelId);
  return blob === null ? null : blobToEmbedding(blob);
}

// A version covers both the file identity and the actual Markdown. Older
// mtime-only entries can never match. A null observation is unverifiable.
type Manifest = Record<string, string | null>;
const MAX_ATTEMPTS = 3;
const MANIFEST_META_KEY = "vault_manifest";
const INDEXED_FIELDS_META_KEY = "indexed_fields_fingerprint";
export function indexedFieldsFingerprint(fields: IndexedFieldDeclaration[]): string {
  return sha256Hex(
    JSON.stringify(
      fields.map(({ field, type, enum: enumValues }) => ({ field, type, enumValues })),
    ),
  );
}

// The same bytes may no longer be indexable, or project different fields,
// after a config reload. loadConfig returns the cached object on a hit.
function sameIndexInputs(vaultRoot: string, staged: DaftariConfig): boolean {
  const live = loadConfig(vaultRoot);
  if (!live.ok) return false;
  if (live.value === staged) return true;
  const inputs = (config: DaftariConfig) =>
    JSON.stringify([config.ignore, config.schemaExtensions, config.indexedFields]);
  return inputs(live.value) === inputs(staged);
}

// Process-local, scoped to one loaded mount. Keep only stamps and version
// hashes, never the text. Neither startup nor rebuild trusts previous stamps.
export type MountVersions = Map<string, FileVersion>;

// Keep the same bounded I/O fan-out for staging and verification (#7).
const REINDEX_IO_CONCURRENCY = 8;

async function buildManifest(
  vaultRoot: string,
  indexed?: ReadonlySet<string>,
  mountVersions?: MountVersions,
): Promise<Manifest | null> {
  const list = await listFiles(vaultRoot);
  if (!list.ok) return null;
  // A rebuild can retry with a different path set.
  if (!indexed) mountVersions?.clear();
  // Rebuild passes have no row set and always verify the staged bytes.
  // Missing rows (including skipped and unreadable files) always retry.
  const entries = await mapWithConcurrency(list.value, REINDEX_IO_CONCURRENCY, async (path) => {
    const known = mountVersions?.get(path);
    if (known && indexed?.has(path) && (await stampMatches(vaultRoot, path, known.stamp)))
      return [path, known.version] as const;
    const snapshot = await readSnapshot(vaultRoot, path);
    if (mountVersions && snapshot.kind === "read")
      mountVersions.set(path, { stamp: snapshot.stamp, version: snapshot.version });
    if (snapshot.kind === "unstable" || snapshot.kind === "missing") return null;
    // A full rebuild records versions for readable parse failures too.
    // At startup re-parse only paths without a row. A valid document
    // missing from SQLite is stale even when its version still matches.
    if (
      indexed &&
      !indexed.has(path) &&
      snapshot.kind === "read" &&
      parseDocument(snapshot.text).ok
    )
      return null;
    return [path, snapshot.version] as const;
  });
  return entries.every((entry) => entry !== null) ? Object.fromEntries(entries) : null;
}

export function readManifest(db: IndexDb): Manifest | null {
  const raw = getMeta(db, MANIFEST_META_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Manifest;
  } catch {
    return null;
  }
}

// Rows and their certificate must change in the same SQLite transaction.
// Reading before an await and then overwriting the entire map loses updates
// to unrelated paths during a burst.
function patchManifest(db: IndexDb, path: string, version: string | null) {
  // SQLite merge-patch addresses keys literally, even for quoted paths.
  // A JSON null removes that key. Leave a malformed manifest stale.
  db.prepare(
    "UPDATE meta SET value = json_patch(value, ?) WHERE key = ? AND json_valid(value)",
  ).run(JSON.stringify({ [path]: version }), MANIFEST_META_KEY);
}

export function evictDocument(db: IndexDb, relPath: string): void {
  db.transaction(() => {
    deleteDocument(db, relPath);
    patchManifest(db, relPath, null);
  })();
}

export function writeManifest(db: IndexDb, manifest: Manifest): void {
  setMeta(db, MANIFEST_META_KEY, JSON.stringify(manifest));
}

function manifestsMatch(a: Manifest, b: Manifest): boolean {
  const paths = Object.keys(a);
  return paths.length === Object.keys(b).length && paths.every((path) => a[path] === b[path]);
}

// A repeated read failure can leave the same row absent across restarts.
// Reuse the readable rows, but never certify an incomplete index as fresh.
export async function isIndexFresh(vaultRoot: string): Promise<boolean> {
  return (await checkStartupIndex(vaultRoot)) === "fresh";
}

export async function checkStartupIndex(
  vaultRoot: string,
  mountVersions?: MountVersions,
): Promise<"fresh" | "partial" | "stale"> {
  const config = loadConfig(vaultRoot);
  if (!config.ok) return "stale";
  const dbResult = openIndexForActiveProvider(vaultRoot);
  if (!dbResult.ok) return "stale";
  const db = dbResult.value;
  try {
    const indexed = new Set(allDocumentPaths(db));
    if (
      getMeta(db, INDEXED_FIELDS_META_KEY) !== indexedFieldsFingerprint(config.value.indexedFields)
    ) {
      return "stale";
    }
    if (!getMeta(db, MANIFEST_META_KEY)) return "stale";
    const current = await buildManifest(vaultRoot, indexed, mountVersions);
    if (!current || !sameIndexInputs(vaultRoot, config.value)) return "stale";
    const stored = readManifest(db);
    if (!stored || !manifestsMatch(stored, current)) return "stale";
    for (const path of indexed) {
      if (!Object.hasOwn(stored, path) || stored[path]?.startsWith(UNREADABLE_PREFIX))
        return "stale";
    }
    const versions = Object.values(current);
    if (versions.length === 0 || versions.includes(null)) return "stale";
    return versions.some((v) => v?.startsWith(UNREADABLE_PREFIX)) ? "partial" : "fresh";
  } finally {
    db.close();
  }
}

// A vault file flagged during a reindex, with a human-readable reason. Used
// for two distinct buckets in ReindexResult — `skipped` (could not be indexed
// at all) and `invalidFrontmatter` (indexed, but its frontmatter failed schema
// validation) — so the server/CLI can surface *why* instead of staying silent.
export interface FlaggedDocument {
  path: string;
  reason: string;
}

export interface ReindexResult {
  documentCount: number;
  chunkCount: number;
  vectorEnabled: boolean;
  // Files that could not be indexed at all: unreadable, or malformed YAML
  // frontmatter. Not present in the index.
  skipped: FlaggedDocument[];
  // Files that WERE indexed but whose frontmatter violates the schema (e.g. an
  // out-of-enum value). validateFrontmatter coerces the offending fields to
  // their defaults for the index row, so the index value can differ from what
  // the file declares. Reported here so that coercion is never silent — the
  // markdown file remains the source of truth; `vault_lint` is the repair path.
  invalidFrontmatter: FlaggedDocument[];
  indexedAt: string;
  // Cache stats: how many chunks needed a fresh embedding vs hit the cache,
  // and how many orphaned embedding rows the gc pass reaped. Useful for
  // tests and for surfacing the O(vault) → O(changed chunks) win.
  embeddedCount: number;
  cacheHits: number;
  orphansRemoved: number;
  // Set when the vault has Daftari write history but no governance journals
  // (the git-clone case, ozor): governance state is gone and IDs restart.
  governanceWarning?: string;
}

export interface ReindexOptions {
  // Fires during the embedding phase (the slow part of a reindex) with the
  // number of chunks embedded so far and the total. Lets a caller report
  // progress so a large-vault reindex is not silent. Total is the number of
  // chunks actually being embedded (cache misses), not the whole vault — a
  // fully-cached reindex calls this zero times.
  onProgress?: (done: number, total: number) => void;
  // Test seam (#54): how many cache-miss chunks are embedded and COMMITTED
  // per batch. Production uses EMBED_COMMIT_BATCH; tests shrink it to drive
  // the interrupted-build resume path without a large fixture.
  embedCommitBatch?: number;
  // #297: skip the embedding pass entirely — the `index: lexical` mount mode.
  // Documents and chunk rows still land, so FTS5 search works; vector ranking
  // reports disabled for this index.
  lexicalOnly?: boolean;
  // #297: skip the staged-actions and derives_from index rebuilds. Those read
  // the vault's `.daftari/*.jsonl` state, which for a federated mount is the
  // REFERENCED vault's private state — mounts expose documents, not vault
  // state, so a mount index must never ingest it.
  skipVaultState?: boolean;
  // Record verified versions during a mount build for subsequent searches.
  mountVersions?: MountVersions;
}

// #54: embeddings land in the durable content-addressed cache PER BATCH, not
// in one end-of-build transaction. The cache thereby doubles as the resume
// checkpoint: a process-lock takeover SIGTERM mid-build loses at most one
// batch, and the next build's existingEmbeddingHashes() pass sees every
// committed batch as a cache hit and embeds only the remainder — no cursor,
// no new state, the table the build already consults IS the watermark.
const EMBED_COMMIT_BATCH = 64;

// Human-readable warning lines for a reindex result's `skipped` and
// `invalidFrontmatter` buckets, or [] when both are empty. Callers write these
// to stderr so documents missing from the index — or indexed with coerced
// frontmatter — are surfaced at reindex time rather than only by a later
// vault_lint pass. Pure: no I/O, so it is unit-testable without a model.
export function reindexWarnings(result: ReindexResult): string[] {
  const lines: string[] = [];
  if (result.skipped.length > 0) {
    lines.push(`${result.skipped.length} document(s) not indexed:`);
    for (const s of result.skipped) lines.push(`  ${s.path}: ${s.reason}`);
  }
  if (result.invalidFrontmatter.length > 0) {
    lines.push(
      `${result.invalidFrontmatter.length} document(s) indexed with invalid frontmatter ` +
        `(values coerced; the markdown file is the source of truth — run vault_lint to repair):`,
    );
    for (const s of result.invalidFrontmatter) lines.push(`  ${s.path}: ${s.reason}`);
  }
  if (result.governanceWarning) lines.push(result.governanceWarning);
  return lines;
}

interface StagedDocument {
  doc: IndexedDocument;
  sources: string[];
  fields: IndexedFieldValue[];
  amends: string[];
  chunks: string[];
  hashes: string[];
}

// The result of staging one file: either a document ready to index (carrying
// an `invalidReason` when its frontmatter failed schema validation but was
// coerced for the index), or a reason it could not be indexed at all. Skipping
// (rather than aborting) keeps one bad file from sinking the whole rebuild;
// carrying reasons keeps both buckets visible to the caller.
type StageOutcome =
  | { kind: "staged"; staged: StagedDocument; invalidReason: string | null; version: string }
  | { kind: "skipped" | "missing" | "unstable" | "failed"; reason: string; version: string | null };

// Reads and parses a single markdown file into the shape the index needs.
// A file that cannot be read or whose YAML is malformed is "skipped" (not
// indexed). A file that parses but has schema-invalid frontmatter is still
// staged for indexing — validation is advisory (a read of such a file
// succeeds; the source of truth is the markdown) — but its `invalidReason` is
// returned so the coercion the index applies is reported rather than silent.
function projectIndexedFields(
  raw: Record<string, unknown>,
  declarations: IndexedFieldDeclaration[],
  invalidFields: Set<string>,
): { fields: IndexedFieldValue[]; extraIssues: Array<{ field: string; message: string }> } {
  const fields: IndexedFieldValue[] = [];
  const extraIssues: Array<{ field: string; message: string }> = [];
  for (const declaration of declarations) {
    const value = raw[declaration.field];
    if (value === undefined || invalidFields.has(declaration.field)) continue;
    if (declaration.type === "number" && typeof value === "number" && Number.isFinite(value)) {
      fields.push({ field: declaration.field, kind: "number", numberValue: value });
      continue;
    }
    if (declaration.type === "boolean" && typeof value === "boolean") {
      fields.push({ field: declaration.field, kind: "boolean", boolValue: value });
      continue;
    }
    if (declaration.type === "date") {
      const normalized =
        value instanceof Date && !Number.isNaN(value.getTime())
          ? value.toISOString().slice(0, 10)
          : typeof value === "string"
            ? normalizeIsoDate(value)
            : null;
      if (normalized !== null) {
        fields.push({ field: declaration.field, kind: "date", textValue: normalized });
      }
      continue;
    }
    if (
      (declaration.type === "string" || declaration.type === "enum") &&
      typeof value === "string"
    ) {
      const bytes = Buffer.byteLength(value, "utf8");
      if (bytes > MAX_INDEXED_FIELD_TEXT_BYTES) {
        extraIssues.push({
          field: declaration.field,
          message: `indexed value is ${bytes} UTF-8 bytes; maximum is ${MAX_INDEXED_FIELD_TEXT_BYTES}`,
        });
        continue;
      }
      fields.push({ field: declaration.field, kind: declaration.type, textValue: value });
    }
  }
  return { fields, extraIssues };
}

async function stageOne(
  vaultRoot: string,
  relPath: string,
  config: DaftariConfig,
  previous?: StageOutcome,
): Promise<StageOutcome> {
  const snapshot = await readSnapshot(vaultRoot, relPath);
  if (snapshot.kind !== "read") return snapshot;
  if (previous?.version === snapshot.version) return previous;
  const parsed = parseDocument(snapshot.text);
  if (!parsed.ok)
    return { kind: "skipped", reason: parsed.error.message, version: snapshot.version };

  // Frontmatter that parses (valid YAML) but violates the schema — e.g. an
  // unknown enum value. validateFrontmatter *coerces* such fields to their
  // fallbacks, so the index row can differ from what the file declares. We
  // still index it (advisory, never hide content — same posture as vault_read),
  // but surface the issues so the divergence isn't silent. vault_lint is the
  // repair path; vault_write rejects the same frontmatter at the write boundary.
  const validated = validateFrontmatter(parsed.value.raw, config.schemaExtensions);
  const invalidFields = new Set(validated.report.issues.map((issue) => issue.field));
  const projection = projectIndexedFields(parsed.value.raw, config.indexedFields, invalidFields);
  const issues = [...validated.report.issues, ...projection.extraIssues];
  let invalidReason: string | null = null;
  if (issues.length > 0) {
    const summary = issues.map((issue) => `${issue.field} (${issue.message})`).join("; ");
    invalidReason = `invalid frontmatter: ${summary}`;
  }

  const fm = validated.frontmatter;
  const body = parsed.value.content;
  // BM25 indexes title, tags, and body together so a title- or tag-only
  // match still ranks.
  const tokens = tokenize(`${fm.title} ${fm.tags.join(" ")} ${body}`);

  const chunks = chunkText(body);
  const hashes = chunks.map((t) => sha256Hex(t));

  return {
    kind: "staged",
    version: snapshot.version,
    invalidReason,
    staged: {
      doc: {
        path: relPath,
        title: fm.title,
        collection: fm.collection || collectionOfPath(relPath),
        domain: fm.domain,
        status: fm.status,
        confidence: fm.confidence,
        updated: fm.updated,
        tags: fm.tags,
        content: body,
        tokens,
        ttlDays: fm.ttl_days,
        created: fm.created,
        supersededBy: fm.superseded_by,
        validFrom: fm.valid_from,
        validUntil: fm.valid_until,
      },
      sources: fm.sources,
      fields: projection.fields,
      amends: fm.amends ?? [],
      chunks,
      hashes,
    },
  };
}

// Skip malformed or unreadable files with a warning. A file that changed
// during the read invalidates the pass. Two unstable reads both have null
// versions and must never compare equal and evict the previous document.
async function stageDocuments(
  vaultRoot: string,
  config: DaftariConfig,
  prior: Map<string, StageOutcome>,
): Promise<
  Result<
    {
      manifest: Manifest;
      staged: StagedDocument[];
      skipped: FlaggedDocument[];
      invalidFrontmatter: FlaggedDocument[];
    } | null,
    Error
  >
> {
  const list = await listFiles(vaultRoot);
  if (!list.ok) return list;

  const manifest: Manifest = {};
  const staged: StagedDocument[] = [];
  const skipped: FlaggedDocument[] = [];
  const invalidFrontmatter: FlaggedDocument[] = [];

  // Bounded fan-out (#7): read+parse REINDEX_IO_CONCURRENCY files at a time.
  // stageOne never throws (failures come back as "skipped" outcomes), and
  // mapWithConcurrency returns outcomes in input order, so the buckets below
  // are filled in exactly the order the serial loop produced.
  const outcomes = await mapWithConcurrency(list.value, REINDEX_IO_CONCURRENCY, async (relPath) => {
    const outcome = await stageOne(vaultRoot, relPath, config, prior.get(relPath));
    prior.set(relPath, outcome);
    return outcome;
  });
  for (let i = 0; i < list.value.length; i++) {
    const relPath = list.value[i] ?? "";
    const one = outcomes[i];
    if (!one) continue;
    if (one.kind === "unstable" || one.kind === "missing") return ok(null);
    manifest[relPath] = one.version;
    if (one.kind !== "staged") {
      skipped.push({ path: relPath, reason: one.reason });
      continue;
    }
    staged.push(one.staged);
    if (one.invalidReason) invalidFrontmatter.push({ path: relPath, reason: one.invalidReason });
  }

  return ok({ manifest, staged, skipped, invalidFrontmatter });
}

// Inserts the chunk rows in a single transaction. Embeddings are persisted by
// the caller (with a model identifier) so the chunk write stays oblivious to
// which model produced the vectors.
function writeChunkRows(db: IndexDb, staged: StagedDocument[]): number {
  let chunkCount = 0;
  // Link resolution runs against the FULL staged path set, built up front —
  // insertion order can never drop an edge whose target lands later (#8).
  const linkIndexes = buildPathIndexes(staged.map(({ doc }) => ({ path: doc.path })));
  const write = db.transaction(() => {
    clearIndex(db);
    for (const { doc, sources, fields, amends, chunks, hashes } of staged) {
      insertDocument(db, doc);
      replaceDocumentFields(db, doc.path, fields);
      replaceDocLinks(db, doc.path, outgoingEdges(doc.content, sources, doc.path, linkIndexes));
      replaceDocAmends(db, doc.path, amends);
      chunks.forEach((text, chunkIndex) => {
        const row: ChunkRowInput = {
          path: doc.path,
          chunkIndex,
          text,
          contentHash: hashes[chunkIndex] ?? "",
        };
        insertChunkRow(db, row);
        chunkCount += 1;
      });
    }
  });
  write();
  return chunkCount;
}

export async function reindexVault(
  vaultRoot: string,
  opts: ReindexOptions = {},
): Promise<Result<ReindexResult, Error>> {
  // Retry only changed inputs. Recheck all versions and the path set, but
  // reuse parsed documents for this config and already committed embeddings.
  // A permanently busy vault must not publish stale rows or retry forever.
  const prior = new Map<string, StageOutcome>();
  let lastConfig: DaftariConfig | undefined;
  let banked = 0;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const config = loadConfig(vaultRoot);
    if (!config.ok) return config;
    if (lastConfig !== config.value) prior.clear();
    lastConfig = config.value;
    const pass = await rebuildPass(vaultRoot, opts, config.value, prior);
    if ("retry" in pass) {
      banked += pass.retry;
      continue;
    }
    if (pass.ok) pass.value.embeddedCount += banked;
    return pass;
  }
  return err(new Error("vault kept changing during reindex; retry when writes settle"));
}

async function rebuildPass(
  vaultRoot: string,
  opts: ReindexOptions,
  config: DaftariConfig,
  prior: Map<string, StageOutcome>,
): Promise<Result<ReindexResult> | { retry: number }> {
  const staging = await stageDocuments(vaultRoot, config, prior);
  if (!staging.ok) return staging;
  if (!staging.value) return { retry: 0 };
  const { manifest, staged, skipped, invalidFrontmatter } = staging.value;

  // Open the index first so we can ask the embeddings cache which (hash,
  // model) pairs already exist before deciding what to embed. Pass the
  // active provider's dim so the sqlite-vec mirror is sized correctly
  // (rebuilt if a previous reindex used a different provider).
  const dbResult = openIndexForActiveProvider(vaultRoot);
  if (!dbResult.ok) return dbResult;
  const db = dbResult.value;

  const indexedAt = new Date().toISOString();
  try {
    // Flatten every chunk's text + hash so we can dedupe and query the cache
    // in one shot. A single hash may appear in multiple files (or repeatedly
    // in one file) — embed it once.
    const allHashes: string[] = [];
    const allTexts: string[] = [];
    for (const s of staged) {
      for (let i = 0; i < s.chunks.length; i++) {
        const h = s.hashes[i] ?? "";
        const t = s.chunks[i] ?? "";
        allHashes.push(h);
        allTexts.push(t);
      }
    }

    const provider = getProvider();
    const cached = existingEmbeddingHashes(db, provider.id, allHashes);

    // Build the deduped miss list. Each unique missing hash gets embedded
    // exactly once; identical chunk text in multiple places shares the row.
    const missTextByHash = new Map<string, string>();
    for (let i = 0; i < allHashes.length; i++) {
      const h = allHashes[i] ?? "";
      if (cached.has(h)) continue;
      if (missTextByHash.has(h)) continue;
      missTextByHash.set(h, allTexts[i] ?? "");
    }
    const missHashes = [...missTextByHash.keys()];
    const missTexts = missHashes.map((h) => missTextByHash.get(h) ?? "");

    const totalChunks = allHashes.length;
    let cacheHits = 0;
    for (const h of allHashes) if (cached.has(h)) cacheHits += 1;

    let vectorEnabled = true;
    let committedEmbeds = 0;
    if (opts.lexicalOnly) {
      // No embedding pass at all (#297 `index: lexical`): cheaper by design,
      // and search against this index degrades to lexical exactly like a
      // model-unavailable build.
      vectorEnabled = false;
    } else if (missTexts.length > 0) {
      const batchSize = opts.embedCommitBatch ?? EMBED_COMMIT_BATCH;
      for (let start = 0; start < missHashes.length; start += batchSize) {
        const sliceHashes = missHashes.slice(start, start + batchSize);
        const sliceTexts = missTexts.slice(start, start + batchSize);
        const embedResult = await embedForIndex(provider, sliceHashes, sliceTexts);
        if (!embedResult.ok) {
          // Model unavailable (or died mid-build). Batches already committed
          // stay in the cache — the next build resumes past them. Documents
          // + chunk rows still land below so BM25 works; vector ranking
          // degrades to nothing for this reindex.
          vectorEnabled = false;
          break;
        }
        const writeEmbeds = db.transaction(() => {
          for (let i = 0; i < sliceHashes.length; i++) {
            const h = sliceHashes[i] ?? "";
            const vec = embedResult.value[i];
            if (!vec) continue;
            insertEmbedding(db, h, provider.id, vec, indexedAt, provider.dim);
          }
        });
        writeEmbeds();
        committedEmbeds += sliceHashes.length;
        opts.onProgress?.(committedEmbeds, missHashes.length);
      }
    } else if (totalChunks === 0) {
      // No chunks at all (empty vault). Treat as vectorEnabled=true by
      // convention — there is nothing to embed but also nothing failed.
      vectorEnabled = true;
    } else {
      // Everything was cached. Vector ranking has data already, so the
      // reindex did not need to load the model — still vector-enabled.
      vectorEnabled = true;
    }

    const governanceWarning = await missingGovernanceJournalsWarning(vaultRoot);
    // Check the path set as well as each staged version. Another publisher
    // can also change a row we already checked while the scan is in flight.
    // Never substitute the later observation for the version we parsed.
    const before = getMeta(db, MANIFEST_META_KEY);
    const current = await buildManifest(vaultRoot, undefined, opts.mountVersions);
    if (
      !current ||
      !manifestsMatch(manifest, current) ||
      before !== getMeta(db, MANIFEST_META_KEY) ||
      !sameIndexInputs(vaultRoot, config) ||
      provider !== getProvider()
    ) {
      return { retry: committedEmbeds };
    }

    const { chunkCount, orphansRemoved } = db.transaction(() => {
      const chunkCount = writeChunkRows(db, staged);
      const orphansRemoved = gcOrphanedEmbeddings(db);

      if (!opts.skipVaultState) {
        // Rebuild the staged-actions index from its canonical jsonl. Like every
        // table here it is a derived cache of an on-disk source of truth; this
        // keeps it in sync after a cold start or a manual index wipe. Best-effort:
        // the staging queue lives in the jsonl, so a rebuild miss never loses data.
        rebuildStagedActionsIndex(db, vaultRoot);

        // Same posture for the derives_from edge store: the jsonl is canonical;
        // this table is the loop's concurrent-read surface (spec §11.3).
        rebuildEdgesIndex(db, vaultRoot);
      }

      // Rebuild the sqlite-vec mirror from the durable `embeddings` cache.
      // The cache is per-(model, content_hash) and is the source of truth;
      // the mirror is a SQL-queryable index of it. We rebuild rather than
      // diff because (a) it's small (one row per active-model chunk) and
      // (b) a vec-table rebuild on provider switch lands here with an empty
      // table, so we need a full repopulation anyway.
      rebuildEmbeddingsVec(db, provider.id);

      setMeta(db, "indexed_at", indexedAt);
      setMeta(db, "vector_enabled", String(vectorEnabled));
      setMeta(db, "embedding_dim", String(provider.dim));
      setMeta(db, "embedding_model", provider.id);
      setMeta(db, INDEXED_FIELDS_META_KEY, indexedFieldsFingerprint(config.indexedFields));
      writeManifest(db, manifest);
      return { chunkCount, orphansRemoved };
    })();
    return ok({
      documentCount: staged.length,
      chunkCount,
      vectorEnabled,
      skipped,
      invalidFrontmatter,
      indexedAt,
      // COMMITTED count, not attempted: an interrupted build reports what it
      // actually banked (#54).
      embeddedCount: committedEmbeds,
      cacheHits,
      orphansRemoved,
      ...(governanceWarning ? { governanceWarning } : {}),
    });
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return err(new Error(`reindex write failed: ${reason}`));
  } finally {
    db.close();
  }
}

export interface IndexDocumentResult {
  chunkCount: number;
  vectorEnabled: boolean;
  // Non-null when the indexed document's frontmatter failed schema validation
  // (values were coerced for the index). The reactive watcher logs this so an
  // out-of-band write of an invalid file is surfaced, not silently coerced —
  // the same guarantee the full-reindex `invalidFrontmatter` bucket gives.
  invalidFrontmatter: string | null;
}

// A watcher can overtake a slow tool write before its self-write marker is
// set. Only the latest pass may publish. Each earlier caller keeps a link to
// its successor's outcome, even if that pass has already left the map.
type Generation = { successor?: Promise<Result<IndexDocumentResult>> };
const generations = new Map<string, Generation>();

// Incrementally updates the index for a single document after a write.
//
// If the index has never been built it falls back to a full reindex, so the
// first write to a fresh vault still produces a complete index rather than a
// one-document one. Otherwise it re-stages just `relPath`, hashes its chunks,
// embeds only those whose (hash, model) pair is not already in the embeddings
// cache, evicts the document's stale chunk rows, and re-inserts.
export function indexDocument(
  vaultRoot: string,
  relPath: string,
): Promise<Result<IndexDocumentResult, Error>> {
  const key = resolve(vaultRoot, relPath);
  const previous = generations.get(key);
  const ticket: Generation = {};
  generations.set(key, ticket);
  const current = () => generations.get(key) === ticket;

  const completion = publish();
  if (previous) previous.successor = completion;
  return completion;

  async function publish(): Promise<Result<IndexDocumentResult>> {
    try {
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const result = await indexPass(vaultRoot, relPath, current);
        if (ticket.successor) return ticket.successor;
        if (result) return result;
      }
      return err(new Error("file kept changing during indexing"));
    } finally {
      if (current()) generations.delete(key);
    }
  }
}

async function indexPass(
  vaultRoot: string,
  relPath: string,
  current: () => boolean,
): Promise<Result<IndexDocumentResult> | null> {
  const config = loadConfig(vaultRoot);
  if (!config.ok) return config;
  // Open the index once and keep this handle for both the empty-check and the
  // incremental write. The previous code opened, checked the count, closed,
  // then reopened — paying the sqlite-vec extension load and 1-vector ABI
  // smoke-test twice per write (finding E5). If the index turns out to be
  // empty we close this handle and delegate to reindexVault, which manages
  // its own connection.
  const dbResult = openIndexForActiveProvider(vaultRoot);
  if (!dbResult.ok) return dbResult;
  const db = dbResult.value;

  // An ignored path is not a document (#646). Evict rather than skip, so a file
  // the list newly covers leaves search on its next event, without a restart.
  if (matchesIgnoreList(relPath, config.value.ignore)) {
    try {
      evictDocument(db, relPath);
      return ok({ chunkCount: 0, vectorEnabled: true, invalidFrontmatter: null });
    } finally {
      db.close();
    }
  }

  if (
    documentCount(db) === 0 ||
    getMeta(db, INDEXED_FIELDS_META_KEY) !== indexedFieldsFingerprint(config.value.indexedFields)
  ) {
    db.close();
    const full = await reindexVault(vaultRoot);
    if (!full.ok) return full;
    return ok({
      chunkCount: full.value.chunkCount,
      vectorEnabled: full.value.vectorEnabled,
      invalidFrontmatter:
        full.value.invalidFrontmatter.find((entry) => entry.path === relPath)?.reason ?? null,
    });
  }

  const provider = getProvider();
  const outcome = await stageOne(vaultRoot, relPath, config.value);
  if (outcome.kind !== "staged") {
    try {
      if (!current() || outcome.kind === "unstable") return null;
      if (outcome.kind === "missing") {
        evictDocument(db, relPath);
        return ok({ chunkCount: 0, vectorEnabled: true, invalidFrontmatter: null });
      }
      return err(new Error(`cannot index document: ${relPath} (${outcome.reason})`));
    } finally {
      db.close();
    }
  }
  const { doc, sources, fields, amends, chunks, hashes } = outcome.staged;

  const createdAt = new Date().toISOString();

  try {
    const cached = existingEmbeddingHashes(db, provider.id, hashes);
    const missTextByHash = new Map<string, string>();
    for (let i = 0; i < hashes.length; i++) {
      const h = hashes[i] ?? "";
      if (cached.has(h)) continue;
      if (missTextByHash.has(h)) continue;
      missTextByHash.set(h, chunks[i] ?? "");
    }
    const missHashes = [...missTextByHash.keys()];
    const missTexts = missHashes.map((h) => missTextByHash.get(h) ?? "");

    let vectorEnabled = true;
    const newlyEmbedded: Array<{ hash: string; vec: Float32Array }> = [];
    if (missTexts.length > 0) {
      const embedResult = await embedForIndex(provider, missHashes, missTexts);
      if (embedResult.ok) {
        const writeEmbeds = db.transaction(() => {
          for (let i = 0; i < missHashes.length; i++) {
            const h = missHashes[i] ?? "";
            const vec = embedResult.value[i];
            if (!vec) continue;
            insertEmbedding(db, h, provider.id, vec, createdAt, provider.dim);
            newlyEmbedded.push({ hash: h, vec });
          }
        });
        writeEmbeds();
      } else {
        vectorEnabled = false;
      }
    }

    // Stale work may populate the content cache but cannot publish a doc.
    if (!current()) return null;
    const check = await readSnapshot(vaultRoot, relPath);
    if (
      !current() ||
      check.version !== outcome.version ||
      !sameIndexInputs(vaultRoot, config.value) ||
      provider !== getProvider()
    )
      return null;

    // Refresh this doc's OUTGOING links against the indexed path universe.
    // Inbound edges to it update as their sources are re-indexed — a doc
    // created after a bare-name link to it was indexed stays unlinked until
    // the linker's next write or a full reindex (accepted
    // reindex-granularity staleness, #8).
    //
    // The path index is O(vault) to build, so it is constructed only when the
    // document actually links out or cites — and outside the write transaction either
    // way, to keep the transaction to row writes. The doc's OWN path is added
    // to the universe (sorted, matching allDocumentPaths' ORDER BY) because a
    // first-time index runs before this doc's row lands: without it, a bare
    // link matching the doc's own basename would resolve to a same-basename
    // sibling instead of being filtered as a self-link.
    let edges: DocEdge[] = [];
    if (extractLinks(doc.content).length > 0 || hasLocalSourceRef(sources)) {
      const universe = allDocumentPaths(db);
      if (!universe.includes(doc.path)) {
        universe.push(doc.path);
        universe.sort();
      }
      edges = outgoingEdges(
        doc.content,
        sources,
        doc.path,
        buildPathIndexes(universe.map((p) => ({ path: p }))),
      );
    }

    const write = db.transaction(() => {
      deleteDocument(db, doc.path);
      insertDocument(db, doc);
      replaceDocumentFields(db, doc.path, fields);
      replaceDocLinks(db, doc.path, edges);
      replaceDocAmends(db, doc.path, amends);
      chunks.forEach((text, chunkIndex) => {
        insertChunkRow(db, {
          path: doc.path,
          chunkIndex,
          text,
          contentHash: hashes[chunkIndex] ?? "",
        });
      });
      // Mirror this document's vectors into `embeddings_vec` under ITS
      // collection (the partition key, 2026-07-26 fusion spec Decision 3).
      //
      // "Already embedded" no longer implies "already mirrored": the same
      // chunk text reaching a second collection — or this document moving to
      // a new one — is a cache hit that still owes the vec table a row. So
      // the loop runs over every chunk hash and asks the table, rather than
      // over the newly-embedded list alone. vec0 supports neither
      // INSERT OR IGNORE nor a unique constraint, so the check is explicit.
      const freshVecs = new Map(newlyEmbedded.map(({ hash, vec }) => [hash, vec]));
      for (const hash of new Set(hashes)) {
        if (hash === "") continue;
        // Drop rows this hash no longer justifies before adding the new one:
        // a document that CHANGED collection keeps its hashes, so its old
        // (hash, collection) row is invisible to every other cleanup path and
        // would otherwise linger forever, eating KNN budget. Runs after the
        // document/chunk rows above are current, so the validity query sees
        // post-write state.
        pruneStaleVecRows(db, hash, provider.id);
        if (hasEmbeddingVec(db, hash, provider.id, doc.collection)) continue;
        const vec = freshVecs.get(hash) ?? readCachedVector(db, hash, provider.id);
        if (vec) insertEmbeddingVec(db, hash, provider.id, doc.collection, vec);
      }
      patchManifest(db, doc.path, outcome.version);
    });
    write();
    return ok({
      chunkCount: chunks.length,
      vectorEnabled,
      invalidFrontmatter: outcome.invalidReason,
    });
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return err(new Error(`index update failed: ${reason}`));
  } finally {
    db.close();
  }
}
