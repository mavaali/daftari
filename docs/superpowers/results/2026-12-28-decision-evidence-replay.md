# What did decision evidence add to the existing workflow?

[DATA] **Keep both rules in the next comparison. Neither earns a default.** On the patched 3.20 server, a reviewer checking the board, blast and a saved receipt could find all nine material cases. Checking every relied-on revision found the same nine with two fewer interruptions. Explicit triggers asked for five fewer reviews than every-edit, at the cost of missing two substantive rewrites.

[DATA] These are 20 predeclared branches of one synthetic Atlas returns decision. They are **not 20 company decisions**. No owner received a notification. Owner response, labor, adoption and avoided harm remain unmeasured. [Pilot design](../specs/2026-12-28-decision-evidence-contracts-design.md) · [Frozen protocol and labels](../specs/2026-12-28-decision-evidence-replay-protocol.md) · [Server fixes](2026-12-28-company-memory-fixes.md).

## Signal comparison

[DATA] Each row uses the same 9 material and 11 nonmaterial episodes. Reviews count potential interruptions once per decision and change. A correct quiet case is a nonmaterial episode with no review. “Plus manual receipts” adds a deliberate comparison to board and blast. It measures what a diligent operator could detect. It does not establish that anyone routinely performs that work.

| [DATA] Workflow | Reviews | Found | False alarms | Missed | Correct quiet | Recall | Precision |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 3.17.0 board + blast | 14 | 7 | 7 | 2 | 4 | 77.8% | 50.0% |
| 3.17.0 plus manual receipts | 15 | 8 | 7 | 1 | 4 | 88.9% | 53.3% |
| 3.20.0 board + blast | 15 | 8 | 7 | 1 | 4 | 88.9% | 53.3% |
| 3.20.0 plus manual receipts | 16 | 9 | 7 | 0 | 4 | 100.0% | 56.3% |
| Both, explicit triggers | 9 | 7 | 2 | 2 | 9 | 77.8% | 77.8% |
| Both, every edit | 14 | 9 | 5 | 0 | 6 | 100.0% | 64.3% |

- [DATA] **Five additional reviews bought two catches.** Every-edit caught the server rewrite and the external rewrite that changed the window from 30 to 14 days. Its three additional false alarms were the unpinned spelling correction, the unrelated enterprise plan edit and a tags-only edit. Both candidates also interrupted for the pinned typo and repeated dissent.
- [DATA] **Both policies caught changes without new source bytes.** The validity boundary and a new logged contradiction triggered review. Neither a pending contribution nor a verification reminder invalidated the terms under either rule.
- [DATA] **The existing tools are a strong comparator.** The 3.20 board missed the external rewrite. Comparing exact versions in the source receipts caught it. The 3.17 board and receipt comparison also missed expiry. The 3.20 board supplied a new grounding warning. The two additional incumbent interruptions on 3.20 were a pending contribution and a verification reminder, both legitimate activities outside the decision owner's job.
- [DATA] **Authorship did not establish novelty.** The second employee repeated an objection heard at consolidation. All four approaches surfaced it. Counting the second signature would have relabeled one false alarm in every arm without changing a single review. The score uses only material reasons.
- [DATA] **Observation is weaker than reliance.** The `background` branch produced a broken compiled input for a team directory. It had no place in the Atlas decision. Neither candidate used the run's read set as an automatic enrollment list.

[HYPOTHESIS] A person may get more value from a named owner, the exact commitment and an explanation of the failed condition than from another warning. Drop the proposal if the stronger manual baseline produces the same timely actions at comparable labor. A tally of detected edits cannot settle that question.

## Per-case audit

[DATA] These are the 3.20 observations with the frozen labels. On 3.17 only the `expiry` classification changes, from Found to Miss in both incumbent columns. The last column names the input that a separate compiled-edge check called broken. It is diagnostic and does not contribute to either policy's score.

| Case | Material | Board + blast | Plus receipts | Explicit | Every edit | Broken input |
| --- | --- | --- | --- | --- | --- | --- |
| `stable` | No | Quiet | Quiet | Quiet | Quiet | — |
| `typo` | No | Noise | Noise | Quiet | Noise | Terms |
| `typo-pin` | No | Noise | Noise | Noise | Noise | Terms |
| `shorter` | Yes | Found | Found | Miss | Found | Terms |
| `shorter-pin` | Yes | Found | Found | Found | Found | Terms |
| `external` | Yes | Miss | Found | Miss | Found | Terms |
| `other-plan` | No | Noise | Noise | Quiet | Noise | Terms |
| `metadata` | No | Noise | Noise | Quiet | Noise | Terms |
| `expiry` | Yes | Found | Found | Found | Found | — |
| `ttl` | No | Noise | Noise | Quiet | Quiet | — |
| `replacement` | Yes | Found | Found | Found | Found | Terms |
| `objection` | Yes | Found | Found | Found | Found | Terms |
| `proposed` | No | Noise | Noise | Quiet | Quiet | — |
| `approved` | Yes | Found | Found | Found | Found | Terms |
| `repeat` | No | Noise | Noise | Noise | Noise | Terms |
| `known` | No | Quiet | Quiet | Quiet | Quiet | — |
| `conflict` | Yes | Found | Found | Found | Found | — |
| `background` | No | Quiet | Quiet | Quiet | Quiet | Background |
| `combined` | Yes | Found | Found | Found | Found | Terms |
| `reverted` | No | Quiet | Quiet | Quiet | Quiet | — |

## How the replay was run

[DATA] The [fixture](../../../test/eval/decision-evidence-fixture.ts) creates a new temporary vault for each episode. It holds the decision and two clock times fixed, applies the change, then calls the existing read, receipt, board and blast paths. The scorer compares board identities and fingerprints, deduplicating findings that appear at both ends. The [two rules](../../../test/eval/decision-evidence-score.ts) receive the observed signals and the preassigned pin. They never inspect materiality. Repeated polls and multiple triggers count once. The [regression checks](../../../test/eval/decision-evidence-replay.test.ts) also exercise a separate restricted record and owner access changes.

[DATA] Run from the repository root with dependencies already installed. The environment flag prints two JSON records, one for observations and one for scoring. Before scoring, the protocol and both incumbent snapshots were recorded. The scored rerun reproduced the stored observations byte for byte after JSON serialization. Only material reasons count toward precision. An additional signature alone earns no credit.

```sh
DAFTARI_REPLAY_547=1 node_modules/.bin/vitest run --disableConsoleIntercept --silent=false test/eval/decision-evidence-replay.test.ts
```

[DATA] The [published protocol](../specs/2026-12-28-decision-evidence-replay-protocol.md) replaces two sentences naming the requester and describing the absence of a default with “Both policies enter the comparison without a default.” The labels, fixtures and scoring rules are unchanged.

| [DATA] Artifact | SHA-256 of the written file |
| --- | --- |
| Protocol frozen before replay | `db3e05c0a64edebd12f2264df32396bd50e354e5113cd27640ccf3a591545114` |
| Published protocol | `83662538fbf855984bcbb7bc1a2e84d9de4ebdedac4477762b4c1070c3423ce9` |
| 3.17.0 baseline | `4a8cc260154ba3328fa6df60bb6957550400160268956785250600016f2294f4` |
| 3.20.0 baseline | `cc2567be8b544284aecbe6e6028496dfa23dfc45f98b6e702505341241428aa3` |

[DATA] The same fixture passed on local 3.17.0 and [3.20.0 at ff9cf6a](https://github.com/mavaali/daftari/commit/ff9cf6a510265235c9a61062bf779996ca84d38a), each with the two P1 fixes. The separate enrollment control round-tripped nested YAML through another write, retained the public decision's version and found no restricted source path in the narrow reader's public read or search. The owner lost the ability to read the source after a role change. Removing the source made it unreadable to the operator too. A review date arrived before the source expired. These are primitive checks, not a deployed access or delivery test.

[DATA] The frozen clock, direct citations, one decision and isolated changes favor interpretability. They do not model a delayed connector, stale index generations, user judgment, overlapping incidents, private cross-team transfers or an edit reverted between observations. The test disables commits and models the temporary vault as having no Git history. The published decision version stayed identical in every branch. No alert policy, adapter or enrollment tool was added to the server.
