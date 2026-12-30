# Search during a 1,000-file burst

[DATA] On [#535](https://github.com/mavaali/daftari/issues/535), scheduled search p95 fell **71–80%**. All nine comparisons improved on both query clocks. All 18 runs returned the expected number of documents, matched every title, body and file, and completed all 40 searches without an error. The freshness check passed on **0/9 before and 9/9 after**. Before the fix, the manifest could lose changes even when the rows were correct.

[HYPOTHESIS] Keep the bounded, in-process queue. In this workload, faster foreground searches, fewer provider calls and lower peak memory justify the extra time for some background writes. Revisit that decision if representative workloads lose the search gain or a single final version is wrong. The test measures a local stand-in. It cannot predict remote provider latency or throughput.

## Measurements

[DATA] Each cell reports the median of three runs on each revision, before → after. Times are in milliseconds. Query p95 starts either at scheduled arrival, including event-loop delay, or at handler entry. Each run takes the 38th of 40 sorted times for each clock.

| Schedule | Scheduled p95 | Handler p95 | Loop p95 | Peak RSS MiB | Index calls | Index texts |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Unique | 4673.1 → 1089.6 | 4011.2 → 947.6 | 1190.1 → 44.5 | 907.5 → 245.2 | 1000 → 146 | 1000 → 1000 |
| Shared | 3004.0 → 870.3 | 2365.6 → 812.0 | 748.2 → 14.4 | 842.0 → 239.5 | 1000 → 98 | 1000 → 100 |
| Deferred | 4693.8 → 956.5 | 3993.4 → 812.2 | 1029.7 → 50.9 | 973.8 → 240.4 | 1000 → 125 | 1000 → 1000 |

[DATA] Draining means the last index call finished. A drain qualifies as time to current only after the subsequent disk, row and freshness checks pass. Verification time itself is excluded. The extra checks and bounded concurrency added 412.0 ms for unique edits and 313.9 ms for deferred edits. Shared edits drained 130.4 ms sooner.

| Schedule | Drained, before → after | Verified current, before → after | Scheduled p95 reduction |
| --- | ---: | ---: | ---: |
| Unique | 4799.4 → 5211.4 | Failed → 5211.4 | 76.7% |
| Shared | 3126.1 → 2995.7 | Failed → 2995.7 | 71.0% |
| Deferred | 4778.5 → 5092.4 | Failed → 5092.4 | 79.6% |

[DATA] Peak simultaneous index calls across all runs fell from 1000 to 2. A separate warm startup check over 1,000 unchanged 8 KiB documents took a median 32.25 → 62.45 ms across 18 probes per revision. Reading the contents catches edits that preserve file size and modification time. These figures exclude initial watcher discovery.

## Reproduce

[DATA] I compared clean archives of [main at 529144f](https://github.com/mavaali/daftari/commit/529144fb9235e8276ac19d042106f2b9319aaf06) and [the patch at 865bd0e](https://github.com/mavaali/daftari/commit/865bd0e8fb6069547d661f37f483b94d4115c493) on macOS arm64 with Node 24.5.0 and the same installed dependencies. The only file copied into the baseline was the [burst harness](../../../scripts/benchmark-index-burst.mjs). Run these commands from each tree, with the harness at the same relative path.

```sh
node --import tsx scripts/benchmark-index-burst.mjs unique
node --import tsx scripts/benchmark-index-burst.mjs shared
node --import tsx scripts/benchmark-index-burst.mjs deferred
```

[DATA] The harness creates a disposable vault per run and uses the real indexer, SQLite, vector mirror and search handler. It injects file notifications with a 1 ms debounce and a four-dimensional embedding provider that takes 5 ms per call. Unique edits have different bodies. Shared edits give each ten files one body. Deferred edits queue unlink, add and change events behind indexing. All runs schedule 40 searches at 20 ms intervals starting 10 ms after the burst. The fixture tests the scheduler after event delivery. It does not measure OS event delivery.

[DATA] I ran each schedule three times, starting with the baseline in rounds one and three and the patch in round two. Each baseline exited 1 with `fresh: false` and `currentMs: null`. All patched processes exited 0. The additional startup probe created a separate lexical index, verified it once, then timed nine calls to `isIndexFresh` per process in before, after, after, before order.

[DATA] The regression checks also reproduced the old race before the fix. On the original nine-case subset, eight tests failed, including reversed completion, an in-flight deletion and a cold rebuild with concurrent edits. On the patched revision 6,100 tests passed, including checks of those three races. Another 17 tests were skipped. The independent [review](https://github.com/mavaali/daftari/pull/704#pullrequestreview-6540701922) requested the raw benchmark evidence.

## Follow-up on mounted vaults

[DATA] The [review of the combined branch](https://github.com/mavaali/daftari/pull/704#discussion_r5083415218) caught a different workload. On 9b51459, the check before federated searches read every file again. After the fix, a loaded mount reuses a version only for an existing row whose device, inode, size and both timestamps still match. The full startup and rebuild checks still read the files. Missing rows and unreadable files are retried.

[DATA] I instrumented Markdown reads on a fresh lexical mount of 1,000 files. Both builds made 2,000 Markdown reads at startup, including verification. These numbers cover nine additional unchanged calls to `ensureMountIndexFresh` on the same mount, excluding search and ranking. Each row shows the median time for one check and total Markdown reads across all nine calls. Each check still lists paths and checks filesystem metadata.

| File size | Median before → after | Reads before → after |
| --- | ---: | ---: |
| 8 KiB | 61.8 → 29.1 ms | 9,000 → 0 |
| 32 KiB | 86.6 → 28.6 ms | 9,000 → 0 |

[DATA] The regression tests in [mount-index.test.ts](../../../test/federation/mount-index.test.ts) and [search.test.ts](../../../test/federation/search.test.ts) check startup, lazy loading, repeated queries, related searches, an inode replacement with the original size and mtime, deletion and recovery of an unreadable file.

## Raw burst output

[DATA] The first two blocks contain every burst run in round order. The last two contain every warm probe. All data came from disposable fixtures.

### Burst on main

```jsonl
{"schedule":"unique","files":1000,"searches":40,"p95FromScheduleMs":4407.2,"p95InHandlerMs":3865.9,"lagP95Ms":1308.6,"lagMaxMs":1406.1,"peakRssMiB":865,"indexCalls":1000,"indexTexts":1000,"queryCalls":40,"maxActiveIndexCalls":721,"drainedMs":4562.1,"currentMs":null,"mismatches":0,"fresh":false,"errors":0}
{"schedule":"shared","files":1000,"searches":40,"p95FromScheduleMs":3004,"p95InHandlerMs":2367.5,"lagP95Ms":748.2,"lagMaxMs":883.4,"peakRssMiB":842,"indexCalls":1000,"indexTexts":1000,"queryCalls":40,"maxActiveIndexCalls":845,"drainedMs":3126.1,"currentMs":null,"mismatches":0,"fresh":false,"errors":0}
{"schedule":"deferred","files":1000,"searches":40,"p95FromScheduleMs":4693.8,"p95InHandlerMs":4004.4,"lagP95Ms":1029.7,"lagMaxMs":2768.2,"peakRssMiB":973.8,"indexCalls":1000,"indexTexts":1000,"queryCalls":40,"maxActiveIndexCalls":1000,"drainedMs":4778.5,"currentMs":null,"mismatches":0,"fresh":false,"errors":0}
{"schedule":"unique","files":1000,"searches":40,"p95FromScheduleMs":4673.1,"p95InHandlerMs":4011.2,"lagP95Ms":1190.1,"lagMaxMs":1586.5,"peakRssMiB":907.5,"indexCalls":1000,"indexTexts":1000,"queryCalls":40,"maxActiveIndexCalls":819,"drainedMs":4799.4,"currentMs":null,"mismatches":0,"fresh":false,"errors":0}
{"schedule":"shared","files":1000,"searches":40,"p95FromScheduleMs":3076,"p95InHandlerMs":2365.6,"lagP95Ms":993,"lagMaxMs":1071.6,"peakRssMiB":853.6,"indexCalls":1000,"indexTexts":1000,"queryCalls":40,"maxActiveIndexCalls":848,"drainedMs":3182.6,"currentMs":null,"mismatches":0,"fresh":false,"errors":0}
{"schedule":"deferred","files":1000,"searches":40,"p95FromScheduleMs":4707.4,"p95InHandlerMs":3993.4,"lagP95Ms":1137.7,"lagMaxMs":2709.5,"peakRssMiB":969.3,"indexCalls":1000,"indexTexts":1000,"queryCalls":40,"maxActiveIndexCalls":1000,"drainedMs":4788.6,"currentMs":null,"mismatches":0,"fresh":false,"errors":0}
{"schedule":"unique","files":1000,"searches":40,"p95FromScheduleMs":4716.5,"p95InHandlerMs":4044.7,"lagP95Ms":943.7,"lagMaxMs":1932.5,"peakRssMiB":949.5,"indexCalls":1000,"indexTexts":1000,"queryCalls":40,"maxActiveIndexCalls":875,"drainedMs":4817.9,"currentMs":null,"mismatches":0,"fresh":false,"errors":0}
{"schedule":"shared","files":1000,"searches":40,"p95FromScheduleMs":2925.1,"p95InHandlerMs":2300.6,"lagP95Ms":735.6,"lagMaxMs":838.9,"peakRssMiB":835.3,"indexCalls":1000,"indexTexts":1000,"queryCalls":40,"maxActiveIndexCalls":840,"drainedMs":3033,"currentMs":null,"mismatches":0,"fresh":false,"errors":0}
{"schedule":"deferred","files":1000,"searches":40,"p95FromScheduleMs":4460.2,"p95InHandlerMs":3869,"lagP95Ms":894.4,"lagMaxMs":2803.9,"peakRssMiB":977.2,"indexCalls":1000,"indexTexts":1000,"queryCalls":40,"maxActiveIndexCalls":1000,"drainedMs":4543.9,"currentMs":null,"mismatches":0,"fresh":false,"errors":0}
```

### Burst on the patch

```jsonl
{"schedule":"unique","files":1000,"searches":40,"p95FromScheduleMs":1095.6,"p95InHandlerMs":962.2,"lagP95Ms":50.5,"lagMaxMs":473.4,"peakRssMiB":254.1,"indexCalls":125,"indexTexts":1000,"queryCalls":40,"maxActiveIndexCalls":2,"drainedMs":5273.4,"currentMs":5273.4,"mismatches":0,"fresh":true,"errors":0}
{"schedule":"shared","files":1000,"searches":40,"p95FromScheduleMs":870.3,"p95InHandlerMs":812,"lagP95Ms":13.7,"lagMaxMs":334.8,"peakRssMiB":240,"indexCalls":98,"indexTexts":100,"queryCalls":40,"maxActiveIndexCalls":2,"drainedMs":2995.7,"currentMs":2995.7,"mismatches":0,"fresh":true,"errors":0}
{"schedule":"deferred","files":1000,"searches":40,"p95FromScheduleMs":956.5,"p95InHandlerMs":812.2,"lagP95Ms":50.9,"lagMaxMs":291.5,"peakRssMiB":240.4,"indexCalls":126,"indexTexts":1000,"queryCalls":40,"maxActiveIndexCalls":2,"drainedMs":5092.4,"currentMs":5092.4,"mismatches":0,"fresh":true,"errors":0}
{"schedule":"unique","files":1000,"searches":40,"p95FromScheduleMs":1089.6,"p95InHandlerMs":947.6,"lagP95Ms":44.5,"lagMaxMs":308.3,"peakRssMiB":242.6,"indexCalls":146,"indexTexts":1000,"queryCalls":40,"maxActiveIndexCalls":2,"drainedMs":5211.4,"currentMs":5211.4,"mismatches":0,"fresh":true,"errors":0}
{"schedule":"shared","files":1000,"searches":40,"p95FromScheduleMs":1045.4,"p95InHandlerMs":933.8,"lagP95Ms":14.4,"lagMaxMs":467.1,"peakRssMiB":239.5,"indexCalls":98,"indexTexts":100,"queryCalls":40,"maxActiveIndexCalls":2,"drainedMs":3065.1,"currentMs":3065.1,"mismatches":0,"fresh":true,"errors":0}
{"schedule":"deferred","files":1000,"searches":40,"p95FromScheduleMs":963.5,"p95InHandlerMs":882.8,"lagP95Ms":53.4,"lagMaxMs":407.9,"peakRssMiB":241.7,"indexCalls":125,"indexTexts":1000,"queryCalls":40,"maxActiveIndexCalls":2,"drainedMs":5218.5,"currentMs":5218.5,"mismatches":0,"fresh":true,"errors":0}
{"schedule":"unique","files":1000,"searches":40,"p95FromScheduleMs":1042.5,"p95InHandlerMs":918.4,"lagP95Ms":29.7,"lagMaxMs":430.2,"peakRssMiB":245.2,"indexCalls":209,"indexTexts":1000,"queryCalls":40,"maxActiveIndexCalls":2,"drainedMs":4900.2,"currentMs":4900.2,"mismatches":0,"fresh":true,"errors":0}
{"schedule":"shared","files":1000,"searches":40,"p95FromScheduleMs":827,"p95InHandlerMs":677.8,"lagP95Ms":18.4,"lagMaxMs":202.1,"peakRssMiB":236.2,"indexCalls":81,"indexTexts":100,"queryCalls":40,"maxActiveIndexCalls":2,"drainedMs":2843.8,"currentMs":2843.8,"mismatches":0,"fresh":true,"errors":0}
{"schedule":"deferred","files":1000,"searches":40,"p95FromScheduleMs":911.3,"p95InHandlerMs":771.5,"lagP95Ms":47.8,"lagMaxMs":387.7,"peakRssMiB":239.9,"indexCalls":125,"indexTexts":1000,"queryCalls":40,"maxActiveIndexCalls":2,"drainedMs":4964.1,"currentMs":4964.1,"mismatches":0,"fresh":true,"errors":0}
```

### Startup on main

```jsonl
{"count":1000,"bytes":8192,"samples":[32.8,33.1,32,31.9,31.5,31.5,31.3,35,31.3],"medianMs":31.9}
{"count":1000,"bytes":8192,"samples":[32.6,31.6,31.9,32.5,32.4,34.1,32.3,33.4,32.2],"medianMs":32.4}
```

### Startup on the patch

```jsonl
{"count":1000,"bytes":8192,"samples":[65.9,65.2,64.8,63.7,63.6,64.5,61.1,64.8,61.6],"medianMs":64.5}
{"count":1000,"bytes":8192,"samples":[63.7,62.8,62.1,59.7,61.2,60.9,60.1,61.6,60.1],"medianMs":61.2}
```
