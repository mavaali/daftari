# Decision evidence replay protocol · 28 December 2026

[DATA] This protocol precedes the paired fixture run for [#547](https://github.com/mavaali/daftari/issues/547). Both policies enter the comparison without a default. The two server fixes are present in every arm. Nothing here enrolls users, changes an approved plan or starts a live pilot.

## Question and unit

[HYPOTHESIS] Does a reason chosen by the owner help find decisions worth reconsidering at a tolerable interruption cost? Reject that premise if a diligent reviewer using existing evidence finds the same useful cases at comparable cost.

[DATA] Each case is a separate possible next week for **one synthetic commitment**. Jo allows Support to promise a 30-day return window for Atlas pilot orders. Asha writes the decision after reading the terms, explicitly cites them in `sources` and carries the same `run_id`. An optional background read is outside the reliance set. The decision and original source version are frozen before the change. The baseline gets the same citation. Jo has access to both sides throughout scored cases.

[DATA] Freeze the clock on 2026-03-25 for enrollment and on 2026-04-01 for evaluation. Each fixture starts in a new temporary vault. No outbound service, real Git history, language model or company data. Use the actual write, read, board, blast and receipt code. Stub only the absence of a Git repository for the receipt. Approval and consolidation cases use the corresponding production handlers. One change episode can generate at most one review per decision in each arm.

## Fixed comparisons

- **Board + blast** — count a new or changed live board finding for the decision. Also count a new or changed finding for the terms if a document blast links those terms to the decision. Compare stable identity and evidence fingerprint. A static dependency alone earns no credit as a change. Include even low-value findings and pending proposals so this arm gets full detection credit.
- **Add receipts** — keep those signals and let a diligent reviewer also compare the relied-on source receipt with its enrolled snapshot. Count a different source version, a new summary flag or a newly open tension ID. Ignore issuance time, receipt digest and unrelated vault history. This is manual work attributed generously to the incumbent. Record the compiled edge separately to show what an extra staleness query would reveal.
- **Explicit** — interrupt on newly superseded evidence, crossing its authored `valid_until`, a newly open dispute, or a version change for an input the owner explicitly pinned. Other changed revisions remain in an operator report.
- **Every edit** — keep those status, time and dispute triggers and review every different exact revision of the same relied-on source. This also handles a validity boundary or dispute with no file edit. Both policies ignore changes to incidental reads. Neither policy receives the materiality label, the case name or future information.

[DATA] Compare the current snapshot with the enrolled one. A quiet recheck must reproduce the same proposed finding and never add an interruption. A finding about an existing dissent alone earns no new alert. A changed document with two reasons counts once. The fixture tests trigger logic, not delivery or human acceptance. Loss of access, unavailable evidence and a scheduled owner check are separate operational controls outside the primary denominator. Report them even when checks fail.

## Cases and labels fixed before measuring

[HYPOTHESIS] “Material” means the owner needs to reconsider whether the scoped promise remains justified, even if the final answer is to reaffirm it. “Quiet” means the facts required to honor that promise have not changed. These are authored test labels, not independent judgments. Treat a repeated objection as quiet for the primary comparison and show the sensitivity if any new opposing principal warrants review. A pin is a policy input. It cannot change a label.

| Case | Change between snapshots | Pin | Expected need |
| --- | --- | --- | --- |
| stable | No change | No | Quiet |
| typo | Correct spelling in the same paragraph | No | Quiet |
| typo-pin | Same correction | Yes | Quiet |
| shorter | Rewrite 30 to 14 days without marking a replacement | No | Material |
| shorter-pin | Same rewrite | Yes | Material |
| external | Same substantive rewrite in an editor outside the server | No | Material |
| other-plan | Change only the enterprise plan in a shared terms document | No | Quiet |
| metadata | Change tags only | No | Quiet |
| expiry | Reach the first day outside the terms' validity window without an edit | No | Material |
| ttl | A reminder to verify passes, with validity unchanged | No | Quiet |
| replacement | A successor formally replaces the policy with a 14-day limit | No | Material |
| objection | Ops supplies a new opposing position about eligibility | No | Material |
| proposed | A proposed position awaits approval, never published | No | Quiet |
| approved | The same objection is approved and published | No | Material |
| repeat | A second principal repeats the exact dissent already heard at consolidation | No | Quiet in primary |
| known | The same already-open objection persists through both snapshots | No | Quiet |
| conflict | A new logged contradiction against another document, with unchanged source bytes | No | Material |
| background | A second page in the same run changes, outside the owner's reliance set | No | Quiet |
| combined | Terms change to 14 and a new objection is logged in the same interval | No | Material |
| reverted | An unobserved edit returns to the exact initial bytes before the next check | No | Quiet at snapshot |

[DATA] For `reverted`, assume no intermediate action. A snapshot cannot tell what happened between observations. For `proposed`, the measurement is interruption of the decision owner. Reviewing a submission remains a separate responsibility. Source approval and organizational ratification have different meanings.

## Scoring and decision gate

[DATA] Freeze and save the incumbent observations before scoring either candidate. Run the same cases against the patched 3.17 and 3.20 trees. Compare case IDs, raw reasons, true and false positives, misses, true negatives, precision = TP / (TP + FP), recall = TP / (TP + FN), cards per episode, and the extra reviews per additional material catch. Report undefined ratios as such. Publish mismatches, failures and both interpretations of repeated dissent. A failure of the harness invalidates that run and requires a documented correction and full rerun. Do not tune trigger rules on outcomes.

[HYPOTHESIS] A useful comparison needs cases where one policy catches a material rewrite the other misses, and cases where exact revisions cause avoidable work. Both outcomes are possible by construction. The case proportions are artificial. No fixture winner chooses a default, estimates real prevalence or meets the human outcome gate. A rate measured here cannot be multiplied into a company-wide benefit.

[HYPOTHESIS] For a later decision, enroll **20 real decisions in one vault over six weeks** with prior owner consent. Lock the enrollment list, reviewer labels and alert budgets before revealing policy identities. Compare paired replay with today's board, blast and saved receipts. Require at least 90% recall, at least 80% precision and at least three separately documented useful reconsiderations or avoided stale actions. A pass licenses a separate proposal. Close or defer if generic churn dominates, owners cannot specify conditions, or incremental value vanishes. Inadequate events mean inconclusive. Do not manufacture adoption with a workflow engine.
