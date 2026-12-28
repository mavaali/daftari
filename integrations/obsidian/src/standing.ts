import { dissentIds } from "../../../src/curation/positions.js";
import type { DocumentView, Draft, Session, Submission } from "./client.js";

export const stances: Record<Draft["stance"], string> = {
  assert: "Support",
  dispute: "Dispute",
  qualify: "Qualify",
};

export const bases: Record<Draft["provenance"], string> = {
  direct: "Primary source",
  synthesized: "Multiple sources combined",
  inferred: "Inference",
};

type Hit = Awaited<ReturnType<Session["search"]>>[number];
type Input = NonNullable<DocumentView["upstream"]>["edges"][number];

export function inputStatus(edge: Pick<Input, "staleness" | "reason"> & { read_version?: string }) {
  if (edge.staleness === "current" && edge.read_version)
    return `Matches the revision read by this run · ${edge.read_version.slice(0, 12)}`;
  if (edge.staleness === "current")
    return "Unchanged since the document was saved · version read by the author unconfirmed";
  return `${edge.staleness} · ${edge.reason}`;
}

// Search carries visible tension counts. An opened document can also report
// a position without a corresponding tension, including approved proposals.
export function resultCautions(hit: Hit, doc?: DocumentView) {
  const labels: string[] = [];
  const source = doc ?? hit;
  if (
    doc
      ? doc.contested || doc.tensionCount || doc.ratified?.open_tension_ids.length
      : hit.contestedCount
  ) {
    labels.push("Contested");
  } else if (doc && standing(doc).challenge) labels.push("Disputed");
  if (source.validity?.state === "expired") labels.push("Expired");
  else if (source.validity?.state === "not-yet") labels.push("Upcoming");
  else if (source.decay?.level === "warn") labels.push("Review age");
  const check = doc
    ? doc.risks.length || doc.contestedInputs || doc.upstream?.banner
    : hit.pendingBrokenUpstream ||
      ("pendingUncheckedUpstream" in hit && hit.pendingUncheckedUpstream) ||
      hit.unverifiableUpstream ||
      hit.hiddenPendingUpstream ||
      ("groundingAtRisk" in hit && hit.groundingAtRisk);
  if (check) labels.push("Check sources");
  return labels;
}

export function standing(doc: DocumentView) {
  const validity = doc.validity;
  const dates =
    validity?.state === "expired"
      ? `Expired on ${validity.until}`
      : validity?.state === "not-yet"
        ? `Starts on ${validity.from}`
        : validity?.state === "in-window"
          ? [
              "In effect",
              validity.from && `from ${validity.from}`,
              validity.until && `until ${validity.until} (exclusive)`,
            ]
              .filter(Boolean)
              .join(" ")
          : "Validity unspecified";
  const kind = doc.retired
    ? "retired"
    : doc.ratified
      ? doc.ratified.open_tension_ids.length
        ? "challenged"
        : "ratified"
      : doc.contested || doc.tensionCount > 0
        ? "contested"
        : "unratified";
  const label = {
    retired: "Retired document",
    challenged: "Ratified · under challenge",
    ratified: "Ratified position",
    contested: "Open disagreement",
    unratified: "No ratified position",
  }[kind];
  const objections = doc.positions.filter((p) => p.stance === "dispute").map((p) => p.principal);
  // Use the core's opposition rule. A live counterposition outside the
  // recorded minority can exist even when no open tension was returned.
  // Show the author's words without inferring a change to the decision.
  const recorded = new Set(doc.ratified?.dissent.map((p) => p.id));
  const id = dissentIds(doc.positions, doc.ratified?.stance ?? "assert").find(
    (id) => !recorded.has(id),
  );
  const challenge = doc.positions.find((p) => p.id === id);
  const age =
    doc.decay?.reasons.join(" · ") ||
    (doc.ttl == null
      ? "No review interval set"
      : `Recent activity within ${doc.ttl} days · verification unknown`);
  return { kind, label, validity: dates, objections, age, challenge };
}

export function describeSubmission(result: Submission) {
  if (result.shadow) return "Shadow mode. Your position was simulated and was not saved.";
  if (result.action === "staged") {
    return [
      `Proposal ${result.stagedId} pending review for ${result.principal}.`,
      "The live document is unchanged.",
      result.conflicts && "Conflicts with another proposal.",
      result.expires && `Expires ${result.expires}.`,
    ]
      .filter(Boolean)
      .join(" ");
  }
  return [
    `Position recorded for ${result.principal}.`,
    result.replaced && "Your previous position remains in history.",
    result.partial && "Tension logging failed. Ask the operator to review the disagreement.",
    result.committed && result.commit ? `Commit ${result.commit}.` : "No Git commit reported.",
  ]
    .filter(Boolean)
    .join(" ");
}

// Only explicit navigation and rechecks of opened citations use vault_read.
// A reference alone never initiates a file read or external request.
export function sourcePath(raw: string): string | null {
  const explicit = raw.startsWith("vault:");
  const path = explicit ? raw.slice(6) : raw;
  if (
    !path ||
    /[:?#\\]/.test(path) ||
    Array.from(path).some((ch) => ch.charCodeAt(0) < 32) ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  )
    return null;
  if (path.endsWith(".md")) return path;
  return explicit ? `${path}.md` : null;
}
