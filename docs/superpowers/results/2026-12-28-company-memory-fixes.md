# Company memory reliability after the two P1 fixes

[DATA] The same disposable team vault and HTTP clients reproduced both failures on 3.17.0 and [3.20.0 at ff9cf6a](https://github.com/mavaali/daftari/commit/ff9cf6a510265235c9a61062bf779996ca84d38a). The table reports observed results before and after the server changes. Each cell applies to both trees unless it names a version. Counts are per document.

| [DATA] Employee action | Before | After |
| --- | --- | --- |
| Li supports, Asha directly objects | 1 tension on read and search | 1 on both |
| Li supports, Dev proposes the same objection, Jo approves | 0 on both despite low confidence | 1 on both, author Dev, no company ruling |
| Jo consolidates, then approves a new objection | 0 open in the decision view | 1 open, Asha remains in dissent at ratification |
| A colleague edits the body or adds a position before approval | Proposal pending | Still pending, no fabricated tension |
| Inspect the two approved documents with the position integrity check | 2 findings | 0 findings |
| Read downstream guidance citing either approved dispute on 3.20 | No contested warning | Contested warning on both |
| Read 30 days, change terms to 14, then save the 30-day brief | `current` | `pending-broken` |
| Save the brief before changing terms | `pending-broken` | `pending-broken` |
| Leave the terms alone | `current` | `current`, pinned to the observed revision |
| Omit the run ID, or read an unrelated page in the same run | 0 or 2 compiled inputs respectively | Still 0 or 2 |

## What changed

- [DATA] **daftari-srv** — the assertion producer marks the new position on the trusted proposal envelope. The direct and approved paths share [one recorder](../../../src/curation/position-tensions.ts) for conflicting pairs after a live write. A generic staged write cannot opt into that behavior via its diff or rationale. Tests cover a superseded position, multiple opponents, rejection, shadow mode, stale proposals, write contention, attribution and a failed tension log. On 3.20, interrupted approval recovery checks the actual positions as well as the body, fills missing tensions, and preserves completed adjudications.
- [DATA] **daftari-l9l** — the [read log](../../../src/curation/read-log.ts) records the served revision for a full tagged read. [Compiled inputs](../../../src/curation/consumes.ts) preserve an unambiguous revision and read time, or the reason no single revision can be established. The [classifier](../../../src/curation/edge-staleness.ts) checks changes since that observation, including edits outside Daftari. Separate comparisons protect against line-ending churn and an unrelated bookkeeping write masking a content change. A mismatch that might be bookkeeping stays unchecked when either content comparison is missing. Read, search, consumes and staleness report the distinction. The 3.20 receipt can also flag an unchecked upstream. Role-limited views omit private input details.
- [DATA] The desktop client reports simulated submissions and distinguishes a matching recorded revision from older save-time evidence. It cannot fix a server that discarded the read version or the proposal type.

## Upgrade and operation

- [DATA] No migration, journal rewrite or backfill runs. Before approving pre-upgrade pending positions, review and restage them with the new server. Older proposals have no trusted assertion marker. Check `vault_lint` position integrity on affected documents and have a reviewer inspect historical omissions. If a live approval returns `tension_error`, the document already changed. Check the log and position before taking further action. Do not retry the whole assertion.
- [DATA] A legacy or ambiguous observation stays `pending-unchecked` unless there is independent evidence of a subsequent change. Use a new, unique `run_id` for a deliberate reread and rewrite. The run ID is caller supplied. A search result alone cannot establish readership. Missing instrumentation is different from a checked input.
- [DATA] The 30-day brief and a decision citing that brief stayed unchanged. Neither version carried this numeric change transitively into an automatic decision warning. The board's [edge adapter](../../../src/board/sources/staleness.ts) deliberately skips compiled inputs. These fixes preserve the distinction between a read, reliance and a human decision.

## Reproduction and boundaries

[DATA] Run the two focused suites with installed dependencies. The HTTP check additionally uses the Obsidian integration source. It talks to a temporary loopback server with synthetic roles and an empty disposable vault.

```sh
node_modules/.bin/vitest run test/tools/ratify-positions.test.ts test/tools/read-evidence.test.ts
node integrations/obsidian/build.mjs
node_modules/.bin/tsx integrations/obsidian/replay.mts --check
```

[DATA] The main verification included type-checks, builds, formatting and 14 focused test files per tree. They passed 171 tests on 3.17 and 178 on 3.20. Additional tool suites passed 120 and 130 respectively with auto-commit disabled and history unavailable. Nineteen Git-dependent cases per tree were excluded from these tool suites. Three additional compiled-source receipt tests passed on 3.20. The [decision replay](2026-12-28-decision-evidence-replay.md) and four board suites added 4 and 119 passing tests respectively on each tree. These are scoped runs. The full repository suite, production identity, commit/recovery with real history, a live rollout and a new native Obsidian run were outside this verification. The first two refused submissions in each final concurrency replay succeeded after a fresh preview. None of the acknowledged submissions disappeared in ten races per tree. That sample does not establish a concurrency guarantee.
