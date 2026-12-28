import type { DocumentView } from "./client.js";
import { button, el, status } from "./dom.js";
import { bases, inputStatus, sourcePath, stances, standing } from "./standing.js";

type Navigation = {
  back: () => void;
  hasParent: boolean;
  follow: (path: string) => void;
  refresh: () => void;
  add: (() => void) | null;
  resume: boolean;
  current: { path: string; title: string } | null;
};

function section(parent: HTMLElement, title: string) {
  const box = el(parent, "section", "df-section");
  el(box, "h3", "", title);
  return box;
}

function cite(parent: HTMLElement, raw: string, nav: Navigation) {
  const path = sourcePath(raw);
  if (path) button(parent, raw, () => nav.follow(path), "df-link df-cite");
  else el(parent, "div", "df-cite", raw);
}

function position(parent: HTMLElement, p: DocumentView["positions"][number], nav: Navigation) {
  const item = el(parent, "div", "df-position");
  const who = el(item, "div", "df-meta");
  el(
    who,
    "strong",
    "",
    p.principal === "unknown" ? "Prior document position · unattributed" : p.principal,
  );
  el(who, "span", p.stance === "dispute" ? "df-caution" : "df-state", stances[p.stance]);
  el(item, "p", "", p.statement ?? "Applies to the document’s title claim.");
  el(
    item,
    "div",
    "df-muted",
    [
      `${p.confidence} confidence`,
      bases[p.provenance],
      `Recorded ${p.created}`,
      p.valid_from && `Applies from ${p.valid_from}`,
    ]
      .filter(Boolean)
      .join(" · "),
  );
  for (const source of p.sources) cite(item, source, nav);
}

export function showDocument(
  root: HTMLElement,
  doc: DocumentView,
  nav: Navigation,
  notice?: string,
) {
  const controls = el(root, "div", "df-controls");
  button(controls, nav.hasParent ? "Back" : "Results", nav.back, "df-link");
  button(controls, "Refresh", nav.refresh, "df-link");
  if (nav.add && !doc.retired && doc.validMetadata)
    button(controls, nav.resume ? "Resume draft" : "Add position", nav.add, "mod-cta");
  if (notice) status(root)(notice);
  const header = el(root, "header", "df-heading");
  el(header, "div", "df-path", doc.path);
  el(header, "h2", "", doc.title);
  const meta = el(header, "div", "df-meta");
  el(meta, "span", "df-state", doc.status);
  el(meta, "span", "", bases[doc.provenance] ?? doc.provenance);
  el(meta, "span", "", `Last activity ${doc.updated || "date unknown"}`);

  const state = standing(doc);
  const callout = el(root, "section", `df-standing df-${state.kind}`);
  el(callout, "strong", "", state.label);
  if (doc.ratified) {
    const org = doc.ratified;
    el(
      callout,
      "p",
      "",
      [stances[org.stance], `${org.confidence} confidence`, org.ratified_by, org.ratified_at].join(
        " · ",
      ),
    );
    if (org.dissent.length && !state.challenge)
      el(callout, "p", "", "See dissent at ratification below.");
  } else if (!state.challenge && (doc.contested || doc.tensionCount)) {
    el(callout, "p", "", "Review the disagreement below before relying on this claim.");
  }
  if (state.challenge) {
    const other = state.challenge;
    const who = other.principal === "unknown" ? "Prior document position" : other.principal;
    el(callout, "p", "df-caution", `${stances[other.stance]} · ${who} · ${other.created}`);
    if (other.statement) el(callout, "p", "df-excerpt", other.statement);
    if (state.objections.length > 1)
      el(callout, "p", "df-muted", "See all current positions below.");
  }
  if (doc.retired && nav.current) {
    const target = nav.current;
    button(
      callout,
      `Open successor · ${target.title || target.path}`,
      () => nav.follow(target.path),
      "df-link",
    );
  }
  if (!doc.validMetadata)
    el(
      callout,
      "p",
      "df-caution",
      "Incomplete or invalid metadata. Check the document with its owner.",
    );
  if (!nav.add)
    el(callout, "p", "df-muted", "Read-only view. This server does not advertise positions.");

  const facts = el(root, "dl", "df-facts");
  function fact(label: string, value: string, warn = false) {
    el(facts, "dt", "", label);
    el(facts, "dd", warn ? "df-caution" : "", value);
  }
  fact(
    "Applies",
    state.validity,
    doc.validity?.state === "expired" || doc.validity?.state === "not-yet",
  );
  fact("Age check", state.age, !!doc.decay);
  fact(
    "Confidence",
    doc.contestedInputs ? `Low for this read · recorded ${doc.confidence}` : doc.confidence,
    !!doc.contestedInputs,
  );
  if (doc.contestedInputs) el(root, "p", "df-warning", doc.contestedInputs.banner);
  if (doc.upstream?.banner) el(root, "p", "df-warning", doc.upstream.banner);
  if (doc.risks.length) {
    const warning = el(root, "div", "df-warning");
    el(warning, "strong", "", "Check the supporting evidence");
    const sources = new Set(doc.risks.map((r) => r.source));
    for (const source of sources) {
      cite(warning, source, nav);
      for (const risk of doc.risks) if (risk.source === source) el(warning, "p", "", risk.detail);
    }
  }

  const body = section(root, "Document");
  el(body, "div", "df-body", doc.content.trim() || "This document has no body.");
  if (doc.tensions.length) {
    const current = section(root, "Open disagreements");
    for (const tension of doc.tensions) {
      const pair = el(current, "div", "df-position");
      el(
        pair,
        "div",
        "df-muted",
        [tension.kind, tension.loggedAt, tension.id].filter(Boolean).join(" · "),
      );
      el(pair, "p", "", tension.claimSelf);
      el(pair, "p", "df-counter", tension.claimOther);
      if (tension.counterpart !== doc.path) cite(pair, tension.counterpart, nav);
    }
    if (doc.tensionCount > doc.tensions.length) {
      el(
        current,
        "p",
        "df-muted",
        `Showing ${doc.tensions.length} of ${doc.tensionCount} visible disagreements.`,
      );
    }
  }
  if (doc.ratified?.dissent.length) {
    const history = section(root, "Dissent at ratification");
    for (const p of doc.ratified.dissent) position(history, p, nav);
  }
  if (doc.positions.length) {
    const people = section(root, "Current positions");
    for (const p of doc.positions) position(people, p, nav);
  }

  const evidence = section(root, "Sources");
  if (!doc.sources.length) el(evidence, "p", "df-muted", "No sources cited.");
  if (doc.sources.length && !doc.supportsGrounding) {
    el(
      evidence,
      "p",
      "df-muted",
      "This server does not report citation risks. Check sources individually.",
    );
  }
  for (const source of doc.sources) {
    cite(evidence, source, nav);
    const info = doc.unverified.find((x) => x.source === source);
    if (info) el(evidence, "p", "df-muted", info.reason);
  }
  if (doc.amendments.length) {
    const changes = section(root, "Amendments");
    for (const change of doc.amendments) {
      button(
        changes,
        `${change.title} · ${change.status}`,
        () => nav.follow(change.path),
        "df-link df-cite",
      );
    }
    if (doc.amendmentCount > doc.amendments.length)
      el(changes, "p", "df-muted", "Only the first visible amendments are shown.");
  }
  if (doc.upstream?.edges.length) {
    const compiled = section(root, "Inputs recorded at save time");
    for (const edge of doc.upstream.edges) {
      cite(compiled, edge.unit, nav);
      el(compiled, "p", "df-muted", inputStatus(edge));
    }
  }
  el(root, "div", "df-revision", `Revision ${doc.version.slice(0, 12)}`);
}
