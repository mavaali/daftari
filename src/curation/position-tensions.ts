import { ok, type Position } from "../frontmatter/types.js";
import { conflictPairs } from "./positions.js";
import { addTension, listTensions, retryOnTensionLease, type TensionLeaseDeps } from "./tension.js";

export interface LandedAssertion {
  title: string;
  positions: Position[];
  newPosition: Position;
  recovery?: boolean;
}

// Both direct and approved assertions reach this point only after a live
// write. A log error is advisory: never ask the caller to replay the write.
export async function recordPositionTensions(
  vaultRoot: string,
  relPath: string,
  { title, positions, newPosition, recovery }: LandedAssertion,
  leaseDeps?: TensionLeaseDeps,
): Promise<{ tension_ids: string[]; tension_error?: string }> {
  // R-5 + locked R-3: one binary tension per NEW conflicting pair, skipped
  // when an OPEN positional tension already names the same two ids on this
  // doc. loggedBy = the asserting principal (DN-3) — the loop-authored
  // ratify gate (CONSOLIDATE_AGENT) never fires on these. Each pair's
  // list→covered→mint runs as one retryOnTensionLease attempt (slice-3
  // §3.5's bounded jittered retry — this contention is system-generated,
  // never caller-visible), with the coverage re-check INSIDE the attempt so
  // a retry never double-mints.
  const tensionIds: string[] = [];
  let tensionError: string | undefined;
  const pairs = conflictPairs(newPosition, positions);
  const claim = (p: Position): string => p.statement ?? `${title} — ${p.stance} (${p.confidence})`;
  for (const pair of pairs) {
    const minted = await retryOnTensionLease(async () => {
      const existing = await listTensions(vaultRoot);
      if (!existing.ok) return existing;
      const covered = existing.value.some(
        (t) =>
          t.kind === "positional" &&
          // An interrupted approval may have logged the pair before the
          // interruption. Never reopen an adjudication during recovery.
          (!t.resolved || recovery) &&
          t.sourceA === relPath &&
          ((t.positionA === pair.a.id && t.positionB === pair.b.id) ||
            (t.positionA === pair.b.id && t.positionB === pair.a.id)),
      );
      if (covered) return ok(null);
      return addTension(vaultRoot, {
        kind: "positional",
        title: `Positional: ${pair.a.principal} vs ${pair.b.principal} on ${title}`,
        sourceA: relPath,
        claimA: claim(pair.a),
        sourceB: relPath,
        claimB: claim(pair.b),
        positionA: pair.a.id,
        positionB: pair.b.id,
        loggedBy: newPosition.principal,
      });
    }, leaseDeps);
    if (!minted.ok) tensionError = minted.error.message;
    else if (minted.value) tensionIds.push(minted.value.id as string);
  }
  return {
    tension_ids: tensionIds,
    ...(tensionError !== undefined ? { tension_error: tensionError } : {}),
  };
}
