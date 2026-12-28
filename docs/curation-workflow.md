# Review a vault without losing the evidence

A finding is a reason to look. A change needs a reason of its own. For a
concrete example, open [Berlin Bureau](../examples/berlin-bureau/README.md).
The chief's hold order tells you what to do tonight. It leaves the two
disagreeing cables on the review list.

## The loop at a glance

1. Check vault health and choose one finding.
2. Read the document, its sources and any contrary evidence.
3. Make a specific, attributable change when the evidence supports it.
4. Recheck the result. Leave unanswered questions and genuine disagreements visible.

For a scheduled review queue, see [operator workflows](operator-workflows.md#build-the-nightly-review-queue).

## 1. Trigger

Start with `vault_status` for an overview. Use `vault_lint` for specific
findings. It reports problems without editing documents. It can also mark
expired staged actions in the review queue.

```jsonc
// vault_status
{}
```

```jsonc
// vault_lint
{ "filter": "staleFiles" }
```

Use `{}` for a summary. The `counts` include findings even when a preview
is empty. A filtered call returns up to 50 findings by default. Set
`limit` to choose the page size and use the check's `nextOffset` as
`offset` for the next page. For a filtered call, `limit: 0` returns the
full staged and shadow lists.

The report can include vault-wide health totals. For the actual visible disagreements use `vault_tension_triage`.
Your role needs read access to both sides of a tension to see it.

## 2. Triage the lint report

These are common findings. Look at the evidence before touching a file.

### 2a. `staleFiles` — past TTL, overdue for review

For each finding, `vault_read` the document (the response carries a `decay`
assessment) and choose:

- **Still true?** Re-verify the content and `vault_write` it back. Every write
  re-stamps `updated`, so this alone resets the staleness clock. To push the
  next review further out, also raise `ttl_days`.
- **No longer true?** `vault_deprecate` it with a reason — and a `superseded_by`
  path if a newer document replaces it.
- **Can't decide?** Leave it untouched. See the gotcha below.

> **Gotcha — do not "flag and forget" by writing into the file.** It is
> tempting to append a `## Needs Review` section. Don't: `vault_append` (like
> every write tool) re-stamps `updated`, which resets the decay score and makes
> the document *drop off the next lint report* — the opposite of flagging it. A
> stale document the loop cannot resolve should be **left stale on purpose** so
> it keeps surfacing. The lint report itself is the review queue; escalate to a
> human through the loop's own output, not by mutating the document.

### 2b. `oldDrafts` — drafts unpromoted past 30 days

A draft that has sat for over 30 days is either ready to promote or ready to
abandon. `vault_read` it and decide — this feeds step 2d.

### 2c. `stagnantLowConfidence` — low confidence, untouched too long

A `confidence: low` document that has not improved in 30+ days. The loop should
either *improve* it — research and `vault_write` with a higher confidence — or,
if it is not worth the effort, `vault_deprecate` it. A document parked at low
confidence forever is noise.

### 2d. Promote mature drafts

For a draft you have reviewed, call `vault_promote`. This example uses the
[forecast](worked-example.md) just before its promotion step. A team can
choose a minimum confidence as an editorial policy.

```jsonc
// vault_promote
{ "path": "pricing/helios-forecast.md", "agent": "agent:curator" }
```

Promotion **refuses** unless the document is currently a draft, its frontmatter
is complete, and a confidence level has been explicitly set — and unless the
loop's role has `promote: true`. A refusal is informative: it tells you exactly
what is missing. Fix that, then re-promote.

### 2e. `orphanFiles` — no inbound links or `sources` citations

A document no other document links to or cites in `sources` is disconnected
knowledge. A backticked path doesn't count; the finding lists documents that
name the orphan that way, which are the first places to look. `orphanSummary`
counts what is left: `nothingRefers` is the documents with no reference of any
kind. For each orphan:

- **Still relevant?** Link it in. Add a wikilink to it from a related hub
  document (`vault_append` a "See also" line, or weave the link into prose), or
  list it in the `sources` of a document built from it.
  `vault_search_related` against the orphan's path finds good homes for the
  link.
- **No longer relevant?** Retire it — `vault_deprecate` it, or `vault_write` it
  back with `status: archived` to keep it for the record without it counting as
  live knowledge.

> A missing inbound link or citation tells you nothing about how often someone reads the file.

### 2f. `unansweredQuestions` — open questions nothing answers

A question in some document's `questions_raised` that no document lists under
`questions_answered`. For each:

- **Answerable now?** Write or extend the document that answers it, and add the
  question to that document's `questions_answered` (normalized text must match
  the raised phrasing for the check to clear it).
- **Genuinely open?** Leave it. An open question is not a defect — it is the
  vault honestly marking its own edges. This check is a *coverage map*, not a
  list of bugs.

---

## 3. Resolve tensions

In the full tool tier, ask for the visible review queue.

```jsonc
// vault_tension_triage
{}
```

Find the tension ID and open both paths with `vault_read`. For each claim,
check which source supports it, when it applied and what else depends on it.
The most recent report can be wrong. A decision to pause can leave both
claims live.

| What you found | How to record it |
| --- | --- |
| Evidence is insufficient | Leave the tension open. Name the missing observation in the review. |
| A successor actually replaces the old document | Preserve the lineage with `vault_supersede` and record the resolution as `superseded`. |
| A claim was wrong | Make and verify the correction. Record `corrected` with the evidence. |
| The team deliberately keeps both views on record | Use `accepted` for an acknowledged, persistent disagreement. This closes the review. |
| The supposed conflict was a false alarm | Explain the distinction and use `invalid`. |

`vault_tension_log` records a new tension. **Use `vault_tension_resolve`
to close one.** The server stamps the time and the connected identity.
A resolution records a decision about the disagreement. Make any necessary
document corrections separately. The log alone doesn't change the source
documents.

For example, suppose two usage reports initially seemed to describe the
same run. You have since checked that the periods differ. Substitute the
actual ID and path from your vault. This example does **not** describe the
unresolved AMBER case.

```jsonc
// vault_tension_resolve
{
  "id": "tension-007",
  "kind": "invalid",
  "rationale": "The trace labels confirm these are different four-week periods.",
  "references": ["pricing/helios-forecast.md"]
}
```

Verify the ID has left the live queue and re-read the documents. A missing
or already resolved ID fails. Resolving a consolidation-loop tension requires
`ratify`. Operators can also review the [Tension Court docket](operator-workflows.md#decide-contradictions-in-tension-court).

## Next

- [Inspect a document's history](getting-started.md#6-check-the-history).
- [Trace the two reports in Berlin Bureau](../examples/berlin-bureau/README.md).
- [Review a vault as an operator](operator-workflows.md).
