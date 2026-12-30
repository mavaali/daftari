# Decision evidence for a named owner

[DATA] **Keep both policies. Measure owner action against today's workflow. Leave the default open.** For [#547](https://github.com/mavaali/daftari/issues/547), a review counts as useful only when it reveals a material reason to reconsider a commitment. This is a design for a bounded comparison. No company decisions are enrolled.

[DATA] In the [paired replay](../results/2026-12-28-decision-evidence-replay.md), explicit triggers missed two unmarked rewrites. Reviewing every edit caught both and added three false alarms. A diligent operator using the 3.20 board, blast and saved receipts could find the same nine material cases as every-edit. Neither proposed rule reached 80% precision. The [frozen protocol](2026-12-28-decision-evidence-replay-protocol.md) covers twenty variations of one synthetic decision. It provides no estimate of human effort or avoided harm.

[HYPOTHESIS] A person responsible for a commitment will act sooner or spend less time reviewing it if the review identifies exactly which premise changed. Drop this bet if the existing workflow delivers the same timely action at comparable cost. A pilot would displace further connector expansion and a general chat front end. It earns that time only if the company can name real commitments, willing owners and observable downstream uses.

## What an owner would see

> **Review the 30-day promise for Atlas pilot orders**
> Asha owns this decision. The terms now allow 14 days. The enrolled version allowed 30. The next affected quote is due Friday.
> Check the two versions against the pilot exception. Revise, pause, withdraw or explain why the existing promise still holds.

[HYPOTHESIS] This example assumes an authorized operator has checked the wording and the next use. A mechanical card can identify a changed revision and link to evidence. It cannot infer that 14 days applies to the pilot. Missing text or timing stays unknown. An owner can reaffirm if a signed pilot exception still grants 30 days. Opening the card, acknowledging it or repeating an objection already considered earns no credit.

[DATA] A read and an explicit dependency answer different questions. The [read log](../../../src/curation/read-log.ts) can establish the bytes seen in a run. The [receipt](../../../src/tools/receipt.ts) reports the versions and standing of cited material. [Board findings](../../../src/board/board.ts) and blast identify potential work and affected documents. A background directory read in the replay became stale without affecting the promise.

[HYPOTHESIS] Add one human choice. The owner identifies the exact claim the company is acting on and the evidence it depends on. Do not enroll a read set, an entire graph neighborhood or every citation automatically. A review leaves the decision, confidence, existing dissent and operational actions intact until a separately authorized person acts.

## Enrollment and access

[HYPOTHESIS] Start with a restricted Markdown review record in an existing operator collection. Its body states the commitment, exclusions and why the sources matter. The following frontmatter fragment illustrates the separate enrollment control using Asha as owner. Versions are placeholders for two exact server values.

```yaml
decision_evidence:
  owner: "human:asha"
  review_by: "2026-04-01"
  decision:
    path: support/atlas.md
    version: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  relies_on:
    - path: policy/terms.md
      version: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      open_tensions: []
      pin_revision: false
```

[DATA] The [control](../../../test/eval/decision-evidence-fixture.ts) round-tripped this nested shape through a second write. Existing code preserves unknown raw YAML. It supplies no typed contract validator. A reader can see raw fields on readable files. Putting a private source name or hash in a broad ruling would disclose it.

[HYPOTHESIS] Require opt-in and a named, authenticated human owner. Confirm [configured membership](../../../src/board/principals.ts) and check actual access separately. An operator verifies the decision and each direct source at one consistent observation, records unresolved tension IDs and preserves the initial standing in restricted evidence. Compare `sources[i].version` with the served version. Receipt issuance time, receipt digest and unrelated vault history cannot establish change. Reject ambiguous inputs, duplicate paths, invalid dates, expired or superseded starting evidence and a changed decision. Record prior dissent explicitly.

[HYPOTHESIS] Restrict the record to operators who can see every reference. Keep it out of the public ruling, backlinks and public search excerpts. Before every display, reassignment and action, recheck the operator and intended recipient against the commitment and all referenced evidence, including successors and both sides of a dispute. An owner receives only a separately checked view. No hidden paths, IDs, counts, previews or historical payloads. Do not rely on a filtered empty list to prove that nothing changed. If a grant changes, suspend delivery and revalidate the complete audience before resuming. If this isolation cannot be maintained, stop the pilot.

## Same evidence, two rules

| [HYPOTHESIS] Change after enrollment | Explicit triggers | Every edit |
| --- | --- | --- |
| Source formally superseded, reaches `valid_until`, or has a newly open dispute | Review | Review |
| Unpinned revision changes, including a silent 30 to 14 rewrite | Quiet report | Review |
| Pinned revision changes, including a typo | Review | Review |
| Same dissent remains open, no other change | Quiet | Quiet |
| Pending proposal, verification reminder or incidental read changes alone | Existing workflow | Existing workflow |
| Owner reaches `review_by` | Scheduled check | Scheduled check |

[HYPOTHESIS] Keep these rules fixed for the comparison. A new tension ID can represent repeated dissent and count as a false alarm. An already known dissent cannot generate a new reason by polling. The [validity boundary](../../../src/curation/validity.ts) starts at the first excluded UTC day. Expiry and a newly logged contradiction can occur without a revision. Scheduled reviews and verification reminders consume time but earn no detection credit by themselves.

[HYPOTHESIS] Generate an operator report with one board-style card per decision and distinct change episode. Use the enrolled decision revision and an episode identifier as the stable key. Fingerprint only the sorted failed conditions, relevant versions, validity boundaries and new dispute IDs. Merge simultaneous reasons and repeated polls. Keep a later independent change visible even when earlier work is deferred. Preserve original timestamps, reasons, assignment and outcome in the restricted record. Recheck immediately before disposition. Reaffirmation requires new justification and deliberate acceptance of any new baseline. A changed ruling ends the old enrollment and requires a fresh opt-in.

[DATA] Existing [reconciliation](../../../src/board/reconcile.ts) can resolve an accepted item when a finding disappears. Fingerprint changes can reopen dismissed findings while accepted and deferred items retain their dispositions. [Board access checks](../../../src/tools/board.ts) rely on the paths carried in the descriptor.

[HYPOTHESIS] Start with in-memory cards outside the shared board ledger. Missing files, revoked access, stale index generations, partial scans or observation failures are operational exceptions for authorized operators. Preserve the last unresolved state, retry from a complete snapshot and log the gap. Never infer recovery from absence. Require complete path checks on current and historical views, separate permission for disposition and tests for deferred changes before any shared adapter. No Tension Court exposure, outbound notifications, client-side policy engine or automatic reversal.

## Owner-action comparison

[HYPOTHESIS] With each owner's consent, enroll 20 decisions in one vault for six complete weeks. Before exposure, freeze the UTC dates, normal review cadence, next-use definition, pins, reviewer instructions, delivery schedule, interruption budget and assignment. Record refusals, enrollment time and cases where owners cannot identify a meaningful condition unaided. An archived replay can estimate detection. Owner action requires prospective observation.

1. **Assign once.** Group decisions connected by a common owner or shared relied-on source, including transitive links. Randomly assign whole groups to current practice, current practice plus explicit prompts, or current practice plus every-edit prompts. Balance risk and expected change frequency where possible. Keep normal safeguards for everyone. Show only the assigned extra prompts. Record crossovers and retain the original assignment for analysis. If the vault has too few independent groups to compare all three workflows, report descriptive evidence and leave the choice open.
2. **Observe every eligible change.** Use an independent audit of source history, supersession, validity dates and dispute events, including changes that produced no alert. Record the actual change time, first available observation and next affected use. Combine reasons from one causal change to one decision. A new unrelated cause begins another episode. Never count an unchanged poll twice. Audit unobserved intervals, reversions and late ingestion. Keep a coverage gap visible even if it affects all arms.
3. **Judge before revealing prompts.** Two reviewers independently decide whether a reasonable owner would need to reconsider the exact commitment, using the facts available then. A third settles disagreement. Hide policy, assignment, response and subsequent outcomes. Record the justification and decision-specific evidence. A second signature on known dissent is quiet. A changed eligibility clause is material even if the owner ultimately reaffirms. Separately verify the usefulness of any claimed action.
4. **Replay four signals.** For every episode, record whether the existing board and blast, those tools plus manual receipt comparison, explicit triggers and every-edit respectively would identify it in time. Preserve actual signal times and late alerts for audit. Manual receipt comparison is a strong offline comparator. Count it as routine human labor only when someone actually performs it. Keep the ordinary workflow as practiced, including incidental discoveries through other channels.
5. **Measure action.** Proposed deadline is 72 hours after the change, shortened by the next affected use. Count actions at the 72-hour limit, always strictly before that use. Follow the last changes through the full window. Keep missing follow-up pending. Intervene immediately for urgent risks in every group, record the rescue and give the candidate no credit for causing that action.

### What counts as an improvement

| [HYPOTHESIS] Metric | Numerator and denominator |
| --- | --- |
| Timely action rate, primary | Material episodes with a documented useful revision, pause, withdrawal or evidence-backed reaffirmation by the deadline, divided by all material episodes in the assigned group. Include all channels. |
| Linked actions | Subset where the assigned workflow prompted the action first, with unique proof and no rescue. Resolve ambiguous attribution against credit. A single saved quote cannot count twice. |
| Work | Combined operator and owner minutes for setup, routine checks, interruptions and follow-up per observed decision-week, including quiet weeks. Separate research-only labeling and offline simulation costs. |
| Detection | Over identical episodes, recall is timely material signals divided by material episodes. Precision is timely material signals divided by timely reviews. Report late and repeated interruptions and their labor separately. |
| Harms and timing | Publish misses, stale uses, rescue count, time to first signal, and response time alongside the fraction with no timely action. Mean latency for completed actions alone hides misses. |

[HYPOTHESIS] Retain proof, timestamps, sensitive text and the ID map in the restricted vault. The companion workbook takes coded observations only. Enter assignments and quiet-week work in Decisions, one observation per episode in Episodes and the audit cutoff in Protocol. Its 120 prepared episode rows are capacity, never a sample limit. Expand and revalidate the calculations before exceeding that capacity. Preserve all cases. A blank workbook contains no human results.

[HYPOTHESIS] Each candidate independently needs **at least 90% recall, 80% precision and three distinct timely useful actions linked to that candidate**. Also require more timely action with no extra labor, or equal timely action with less labor, against current practice. Report raw counts, group sizes and differences. Remove each exposure group in turn and recompute the direction. Missing denominators, fewer than three possible material actions in an assignment, unresolved labels, materially incomplete coverage or dependence on one group mean inconclusive. A scorecard result below target for lack of opportunity cannot support rejection. A small pilot cannot establish general company-wide effects.

[HYPOTHESIS] Stop or defer if ordinary churn dominates, owners cannot express conditions, access fails or current practice produces equivalent outcomes at comparable effort. Publish failures. A pass earns a separate scoped proposal. If both pass, retain both for review. Neither the experiment nor the scorecard chooses a default automatically.

## Readiness for live use

[DATA] [#534](https://github.com/mavaali/daftari/issues/534) and [#539](https://github.com/mavaali/daftari/issues/539) were closed at the design check. [#535](https://github.com/mavaali/daftari/issues/535) remained open. It describes overlapping index updates that can leave older content marked fresh. The [two P1 fixes](../results/2026-12-28-company-memory-fixes.md) address attribution of approved objections and the revision actually read. They do not establish index freshness.

[HYPOTHESIS] Keep live reliance gated on resolving or independently excluding that race, proving access and complete-snapshot behavior, obtaining owner consent and locking the protocol. The next decision is whether a named owner acted better for the time spent. A new signal alone cannot answer it.
