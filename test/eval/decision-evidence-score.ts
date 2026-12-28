// Offline comparison only. Apply the two proposed rules to identical
// observations. Only the grader below sees which events were material.
import type { Episode, observe } from "./decision-evidence-fixture.js";

type Row = Awaited<ReturnType<typeof observe>>;
export type Signals = Pick<Row, "superseded" | "expired" | "newDisputes" | "revised" | "pinned">;
type Mode = "explicit" | "every";

export function reasons(s: Signals, mode: Mode): string[] {
  const out: string[] = [];
  if (s.superseded) out.push("superseded");
  if (s.expired) out.push("expired");
  if (s.newDisputes > 0) out.push("dispute");
  if (s.revised && (mode === "every" || s.pinned)) out.push("revision");
  return out;
}

function incumbent(row: Row) {
  const board = [...new Set([...row.decisionBoard, ...(row.linked ? row.termsBoard : [])])];
  const receipts = [...board, ...row.receiptFlags];
  if (row.newDisputes) receipts.push("new tension on receipt");
  if (row.revised) receipts.push("different receipt source version");
  return { board, receipts };
}

// The unit is one decision/change episode. Identical repeat polls are not
// additional alerts. An inconsistent replay is a fixture error.
export function summarize(rows: { id: string; material: boolean; reasons: string[] }[]) {
  const seen = new Map<string, string>();
  const hits: string[] = [],
    noise: string[] = [],
    missed: string[] = [];
  for (const { id, material, reasons } of rows) {
    const key = JSON.stringify([material, reasons]);
    if (seen.has(id)) {
      if (seen.get(id) !== key) throw new Error(`inconsistent duplicate: ${id}`);
      continue;
    }
    seen.set(id, key);
    if (reasons.length) (material ? hits : noise).push(id);
    else if (material) missed.push(id);
  }
  const tp = hits.length,
    fp = noise.length,
    fn = missed.length;
  return {
    cards: tp + fp,
    tp,
    fp,
    fn,
    tn: seen.size - tp - fp - fn,
    precision: tp + fp ? tp / (tp + fp) : null,
    recall: tp + fn ? tp / (tp + fn) : null,
    hits,
    noise,
    missed,
  };
}

// Locked before observation. Only a material reason to reconsider earns
// credit. Neither policy is told the episode's name.
const material = new Set<Episode>([
  "shorter",
  "shorter-pin",
  "external",
  "expiry",
  "replacement",
  "objection",
  "approved",
  "conflict",
  "combined",
]);

export function compare(rows: Row[]) {
  const cases = rows.map((row) => ({
    id: row.id,
    material: material.has(row.id),
    ...incumbent(row),
    explicit: reasons(row, "explicit"),
    every: reasons(row, "every"),
  }));
  const arm = (key: "board" | "receipts" | Mode) =>
    summarize(cases.map((c) => ({ id: c.id, material: c.material, reasons: c[key] })));
  return {
    cases,
    primary: {
      board: arm("board"),
      receipts: arm("receipts"),
      explicit: arm("explicit"),
      every: arm("every"),
    },
  };
}
