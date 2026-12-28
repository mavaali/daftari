import type { DocumentView, Draft, Preview, Session } from "./client.js";
import { button, el, errorText, field, status, submitButton } from "./dom.js";
import { bases, describeSubmission, stances } from "./standing.js";

export function compose(
  root: HTMLElement,
  session: Session,
  doc: DocumentView,
  signal: AbortSignal,
  saved: Draft | undefined,
  finish: (message?: string, refresh?: boolean, draft?: Draft) => void,
) {
  const panel = el(root, "section", "df-compose");
  el(panel, "div", "df-path", `${doc.path} · ${doc.version.slice(0, 12)}`);
  el(panel, "h2", "", doc.title);
  el(
    panel,
    "p",
    "df-subtitle",
    "This updates your position or stages it for review. It does not ratify a company decision.",
  );
  const form = el(panel, "form", "df-draft");
  const fields = el(form, "div", "df-pair");
  function select(label: string, name: string, values: Record<string, string>, parent = fields) {
    const list = el(field(parent, label), "select");
    list.name = name;
    list.required = true;
    el(list, "option", "", "Choose…").value = "";
    for (const [key, value] of Object.entries(values)) el(list, "option", "", value).value = key;
    return list;
  }
  const stance = select("Stance", "stance", stances);
  const confidence = select("Confidence", "confidence", {
    low: "Low",
    medium: "Medium",
    high: "High",
  });
  el(
    form,
    "div",
    "df-muted",
    "Dispute challenges a claim. Qualify adds context without opening a conflict.",
  );
  const statement = el(field(form, "Your position"), "textarea");
  statement.name = "statement";
  statement.placeholder = "What do you believe, and why?";
  statement.required = true;
  statement.rows = 4;
  const basis = el(form, "div", "df-pair");
  const provenance = select("Basis", "provenance", bases, basis);
  const validFrom = el(field(basis, "Applies from · optional"), "input");
  validFrom.type = "date";
  validFrom.name = "valid_from";
  const sources = el(field(form, "Sources · optional"), "textarea");
  sources.name = "sources";
  sources.placeholder = "One reference per line";
  sources.rows = 2;
  if (saved) {
    stance.value = saved.stance;
    confidence.value = saved.confidence;
    provenance.value = saved.provenance;
    validFrom.value = saved.validFrom ?? "";
    statement.value = saved.statement;
    sources.value = saved.sources.join("\n");
  }
  el(
    form,
    "div",
    "df-muted",
    "Cite a vault path you opened here to recheck that revision when you submit.",
  );
  const feedback = status(form);
  const controls = el(form, "div", "df-actions");
  button(controls, "Cancel", () => finish());
  submitButton(controls, "Preview");
  stance.focus();
  form.onsubmit = (event) => {
    event.preventDefault();
    if (form.hidden) return;
    try {
      const draft: Draft = {
        stance: stance.value as Draft["stance"],
        confidence: confidence.value as Draft["confidence"],
        provenance: provenance.value as Draft["provenance"],
        validFrom: validFrom.value,
        statement: statement.value,
        sources: sources.value.split(/\r?\n/),
      };
      const preview = session.preview(doc, draft);
      feedback();
      form.hidden = true;
      confirm(preview, draft);
    } catch (error) {
      feedback(errorText(error), true);
    }
  };
  function confirm(preview: Preview, draft: Draft) {
    const box = el(panel, "div", "df-preview");
    const args = preview.args;
    el(box, "h3", "", "Review your position");
    el(box, "strong", "", `${stances[args.stance]} · ${args.confidence} confidence`);
    el(
      box,
      "div",
      "df-muted",
      bases[args.provenance] + (args.valid_from ? ` · Applies from ${args.valid_from}` : ""),
    );
    el(box, "p", "df-body", args.statement);
    for (const source of preview.references) {
      const row = el(box, "div");
      el(row, "div", "df-cite", source.label);
      el(
        row,
        "div",
        "df-muted",
        source.version
          ? `Will recheck revision ${source.version.slice(0, 12)}`
          : "Reference only · revision unchecked",
      );
    }
    el(
      box,
      "p",
      "df-muted",
      "Your server account will be recorded. People who can read this document may see your statement and sources. A new position replaces your prior position on this document.",
    );
    const notice = status(box);
    const bar = el(box, "div", "df-actions");
    const edit = button(bar, "Edit", () => {
      box.remove();
      form.hidden = false;
      statement.focus();
    });
    const send = button(
      bar,
      "Submit position",
      async () => {
        if (send.disabled || signal.aborted) return;
        send.disabled = edit.disabled = true;
        notice("Checking the document and submitting…");
        try {
          const answer = await preview.submit();
          if (!signal.aborted) finish(describeSubmission(answer), true);
        } catch (error) {
          if (signal.aborted) return;
          notice(errorText(error), true);
          bar.replaceChildren();
          if (error instanceof Error && "reviewRequired" in error && error.reviewRequired) {
            button(bar, "Review changes", () =>
              finish(
                "Draft kept in this tab. Check the document and its sources before resuming.",
                true,
                draft,
              ),
            ).focus();
            return;
          }
          el(
            box,
            "p",
            "df-muted",
            "Copy any text you want to keep before refreshing. Drafts stay in this view.",
          );
          button(bar, "Refresh document", () => finish(undefined, true)).focus();
        }
      },
      "mod-cta",
    );
    edit.focus();
  }
}
