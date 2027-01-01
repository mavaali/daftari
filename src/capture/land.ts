// src/capture/land.ts
//
// Saves inbox claims as draft documents. Runs inside the stdio server, which
// already holds the vault's process lock, once its index is ready.
//
// Only a word-for-word repeat is dropped here. Embedding similarity cannot tell
// a repeat from an update: "uses npm instead of pnpm" and its opposite score
// higher than most real restatements, and an update is what capture must keep.

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AccessContext } from "../access/rbac.js";
import { canWrite, isProposeOnly } from "../access/rbac.js";
import type { ExtractedClaim } from "../distill/extract.js";
import { ok, type Result } from "../frontmatter/types.js";
import { slugifyKey } from "../import/langgraph-store.js";
import { loadTargetDocument, vaultWrite } from "../tools/write.js";
import { sha256Hex } from "../utils/hash.js";
import type { CaptureStore, InboxEntry } from "./store.js";

export const CAPTURE_COLLECTION = "captured";
const CAPTURE_AGENT = "agent:capture";

export interface LandResult {
  /** Paths of the drafts created. */
  landed: string[];
  /** Claims already saved word for word. */
  repeats: number;
  /** Claims that could not be saved; their inbox file is kept for next time. */
  failed: number;
  /** Inbox files that did not parse. */
  rejected: number;
  /** Set when nothing was attempted. */
  refused?: string;
}

/** Same words, ignoring case, spacing and closing punctuation. */
function normalized(statement: string): string {
  return statement
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!\s]+$/, "");
}

/** The nth place to save this wording; later ones are used once earlier notes are retired. */
function draftPath(claim: ExtractedClaim, n: number): string {
  const key = normalized(claim.statement) + (n === 0 ? "" : `\u0000${n}`);
  const hash = sha256Hex(key).slice(0, 12);
  return join(CAPTURE_COLLECTION, `${slugifyKey(claim.statement)}--${hash}.md`);
}

// The path is derived from the wording, so an existing file is either a repeat
// or this claim saved by an interrupted run: null, skip it both ways. Retired
// documents are passed over, because the fact is being stated again. A file
// that cannot be read might be either, so that is an error, not a repeat.
async function freePath(
  vaultRoot: string,
  claim: ExtractedClaim,
): Promise<Result<string | null, Error>> {
  for (let n = 0; ; n++) {
    const path = draftPath(claim, n);
    if (!existsSync(join(vaultRoot, path))) return ok(path);
    const existing = await loadTargetDocument(vaultRoot, path, "capture");
    if (!existing.ok) return existing;
    const { status } = existing.value.parsed.frontmatter;
    if (status !== "superseded" && status !== "deprecated") return ok(null);
  }
}

function draftBody(claim: ExtractedClaim, entry: InboxEntry): string {
  return [
    claim.statement.trim(),
    "",
    "## Provenance",
    "",
    "Captured automatically from a session and not reviewed. It records what was",
    "said, not permission to act on it.",
    "",
    `- **Session:** \`${entry.session_id.replace(/[`\r\n]/g, "")}\``,
    ...(claim.said_at !== undefined ? [`- **Said at:** ${claim.said_at}`] : []),
    ...(claim.run_meta ? [`- **Extracted by:** \`${claim.run_meta.requestedModel}\``] : []),
    "",
  ].join("\n");
}

/** Throws when the capture folder cannot be read; the caller reports it. */
export async function landInbox(
  store: CaptureStore,
  vaultRoot: string,
  access: AccessContext,
): Promise<LandResult> {
  const result: LandResult = { landed: [], repeats: 0, failed: 0, rejected: 0 };
  // A propose-only write would queue a proposal, which expires unseen.
  if (!canWrite(access.role, CAPTURE_COLLECTION) || isProposeOnly(access.role)) {
    const refused = `role '${access.roleName}' cannot write drafts to ${CAPTURE_COLLECTION}/`;
    return { ...result, refused };
  }
  const { entries, rejected } = store.readInbox(vaultRoot);
  result.rejected = rejected;
  for (const { name, entry } of entries) {
    let failedHere = 0;
    for (const claim of entry.claims) {
      const free = await freePath(vaultRoot, claim);
      if (!free.ok) {
        failedHere++;
        continue;
      }
      const path = free.value;
      if (path === null) {
        result.repeats++;
        continue;
      }
      const written = await vaultWrite(
        vaultRoot,
        {
          path,
          agent: CAPTURE_AGENT,
          reason: "captured from a session",
          run_id: entry.run_id,
          body: draftBody(claim, entry),
          frontmatter: {
            title: claim.proposed_frontmatter.title,
            created: entry.captured_at.slice(0, 10),
            domain: "accumulation",
            collection: CAPTURE_COLLECTION,
            status: "draft",
            confidence: "low",
            provenance: "synthesized",
            proposed_by: CAPTURE_AGENT,
            sources: [`distill:claude-session-${entry.session_id}#${claim.claim_key}`],
            superseded_by: null,
            ttl_days: null,
            ...(claim.said_at !== undefined ? { said_at: claim.said_at } : {}),
          },
        },
        access,
      );
      if (written.ok) result.landed.push(path);
      else failedHere++;
    }
    result.failed += failedHere;
    // Kept on failure: claims already saved are skipped as repeats next time.
    if (failedHere === 0) store.removeInbox(name, entry);
  }
  return result;
}
