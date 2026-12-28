# Reading and search during text preparation

The measurements on this page belong to `50cf425492aa04f323254e9be5562cfd310815a6` and its recorded worker. For current Ferae results see [service measurements](architecture/performance.md). Use the [local load guide](local-load.md) to include uploads, queue pressure, tools or CSV assembly.

The corrected three-arm experiment completed **1,140 measured authenticated HTTP requests**, 54 warm-up requests, nine warm runs and 15 fresh-server runs without an HTTP or processing failure. All processing arms produced the same output fingerprint. These results **do not accept a default switch to Rust**: pooled warm P95 improved, but individual repetitions and cold position/recent-reading samples exceeded the 10% regression guardrail. Rust also completed fewer background tasks per second and did not achieve a 20% memory improvement.

[Recorded request samples, summaries and provenance](processing-mixed-results.json) preserve the final experiment. The raw report is reproducible at `work/benchmarks/mixed/report.json`; its checksum is included in the tracked JSON. Development smoke runs and an earlier candidate without the current TypeScript yielding policy are excluded.

## Workload and controls

One disposable `*_test` PostgreSQL database schema contains **1,000 documents and 100,000 source blocks**. Fixture normalization and FTS terms use the production `normalizeSearch` and `Intl.Segmenter`/`tokenize` contracts before measured work. No real library data is read or changed. The owned schema and child processes were removed after completion; a subsequent check found zero remaining `mixed_*` schemas.

An independent Node client sends actual loopback HTTP requests to the complete Fastify application, using an ordinary synthetic account session. Thus timing includes authentication, PostgreSQL queries, serialization, network/client parsing and service event-loop contention. The two closed-loop request lanes issue one search alongside one reading request: 50 source blocks, saved position, or six recent-reading items. Searches rotate through `燃气轮机`, `blade cooling` and `research topic 12`. This measures API latency, not browser rendering or a fixed-arrival-rate capacity limit.

In the **same Node service process**, one saturated processing slot repeatedly splits and tokenizes the same 947,712-UTF-16-unit Unicode input and checks its output fingerprint. The three arms are:

| Arm | Processing policy |
|---|---|
| Baseline TS | Helpers pinned at `94661605f048356df7adb9c55a5c00b7e3f92135`, synchronous token preparation and whole-array JSON fingerprinting |
| Optimized TS | Current helpers, reused segmenter, preparation and incremental fingerprinting yield every 16 records |
| Rust | Current Rust adapter/worker for splitting; the same TypeScript tokenizer and **same 16-record yielding policy** as optimized TS |

The bounded policy matches the current `saveBlocks` implementation; its source hash is recorded. The baseline represents pinned preparation helpers, **not** the complete historical database publication pipeline. All arms use the same current HTTP handlers, authentication and SQL. Rust includes an independent process and asynchronous handoff, so the experiment measures architecture/scheduling as well as language implementation. It does not isolate a pure language speedup.

Each warm run excludes three paired route warmups, then records **20 samples for each reading endpoint and 60 search samples**. Three repetitions rotate arm order, producing 60 warm samples per reading endpoint and 180 searches per arm. Five further fresh application/worker processes per arm each issue four requests. OS and PostgreSQL caches are retained: “process-cold” is not a cold filesystem/database test, and position/recent requests follow the first blocks/search pair. Nearest-rank P95 is used; with five cold samples, P95 is their maximum.

The background slot stays saturated until the request sequence ends; task counts therefore vary with throughput and request duration. Request, complete-processing and resource windows are recorded separately. Processing throughput includes the final task drained after requests finish. Resource/task counters include warmup and drain. There are no upload, PDF, durable-job, database-index-publication or model operations in this background workload; full import-pipeline testing is a separate experiment.

## Warm HTTP results

Cells show pooled **median / P95 milliseconds** across the three warm repetitions.

| Endpoint | Baseline TS | Optimized TS | Rust |
|---|---:|---:|---:|
| Source blocks | 759.0 / 963.8 | 26.5 / 50.7 | 24.2 / 43.8 |
| Saved position | 514.2 / 679.6 | 17.7 / 35.1 | 16.8 / 31.4 |
| Recent reading | 408.1 / 594.6 | 14.8 / 37.6 | 14.7 / 33.9 |
| Search | 803.1 / 1,155.1 | 110.1 / 331.9 | 101.8 / 267.3 |

The large baseline-to-optimized difference primarily demonstrates the importance of bounded TypeScript work on the service event loop. It must not be credited to Rust. The earlier candidate omitted that optimization and was discarded after review.

Pooled warm Rust P95 is within the 10% guardrail for all four endpoints, but repeat-level results are inconsistent:

| Repeat | Optimized TS search P95 | Rust search P95 | Rust position P95 change | Rust recent-reading P95 change |
|---|---:|---:|---:|---:|
| 1 | 278.8 ms | 292.7 ms | +38.7% | +50.8% |
| 2 | 316.9 ms | 262.1 ms | −12.6% | +14.8% |
| 3 | 365.8 ms | 265.8 ms | −29.6% | −58.3% |

Positive changes mean slower than optimized TS in the corresponding repeat. The broad and overlapping run variation does not support treating the pooled result as a stable regression guarantee.

## Fresh-server HTTP results

Cells show **median / maximum milliseconds** across five fresh processes; the maximum is also the reported nearest-rank P95.

| Endpoint | Baseline TS | Optimized TS | Rust |
|---|---:|---:|---:|
| Source blocks | 1,398.7 / 2,573.3 | 80.1 / 119.1 | 57.5 / 84.8 |
| Saved position | 462.1 / 650.0 | 29.4 / 49.9 | 21.3 / 59.9 |
| Recent reading | 462.3 / 648.1 | 28.0 / 50.7 | 30.7 / 60.9 |
| Search | 2,422.2 / 2,922.0 | 333.8 / 352.7 | 329.4 / 337.5 |

Cold saved-position and recent-reading P95 are about **20% worse** than optimized TS. Five samples are insufficient for a stable tail estimate, but these observed regressions cannot be reported as passing the requested 10% guardrail.

## Processing throughput and resources

Values below are medians of the three warm runs. CPU totals cover each entire run, whose background-task counts and duration differ; lower total CPU is not a processing speedup.

| Arm | Background tasks/s | Application-tree peak MiB | PostgreSQL RSS-sum peak MiB | Simultaneous application + DB RSS-sum peak MiB | Application CPU s | DB CPU s |
|---|---:|---:|---:|---:|---:|---:|
| Baseline TS | 9.23 | 602.92 | 1,114.94 | 1,715.52 | 57.31 | 8.66 |
| Optimized TS | 9.00 | 521.46 | 1,102.65 | 1,620.43 | 10.57 | 7.78 |
| Rust | 7.82 | 500.88 | 961.33 | 1,462.04 | 9.85 | 7.54 |

Rust's median background throughput is **13.1% lower** than optimized TS. Its application-tree peak RSS median is only **3.9% lower**, with overlapping ranges: optimized TS 517.84–526.70 MiB; Rust 489.00–542.07 MiB. This does not meet the 20% processing-memory threshold. The Rust file-backed protocol also produced approximately 132–134 MiB of observed physical writes in the two warm runs where counters remained available; optimized TS reported zero. Unreadable/exited-process disk counters remain `null`, not fabricated zeroes.

Linux `/proc` sampling reconstructs process trees using parent PIDs every approximately 100 ms. It includes the application and its Rust descendants, and separately the existing disposable PostgreSQL process tree. Sampling may miss short peaks and final counters. **Summed PostgreSQL RSS double-counts shared pages**; the combined column is an observed RSS sum, not physical memory consumption or proof of a total-memory saving. The sampler/client is outside those trees; its CPU is retained separately in JSON. PostgreSQL counters could include other clients; other build, browser, packaging and benchmark jobs were held during this corrected run, but the host was shared.

## Environment, scope and reproduction

The application source was `50cf425492aa04f323254e9be5562cfd310815a6`; instrumentation and relevant source hashes are recorded separately and rechecked after the matrix. The measured release worker is the actual jointly built/package-selected binary **`99d9136822bc28b1944285167b0c892f31ebd48b551befececcc90a96a2efdee`**. This does not relabel earlier unloaded microbenchmarks that used the different worker-only build.

The host ran Linux x64, Node `v24.22.1`, PostgreSQL `17.12` and Intel Xeon Platinum 8573C. Application/worker affinity was CPUs `0,1`; client and PostgreSQL retained `0-4`. The shared outer cgroup limits were four CPU-equivalents (`400000 100000`) and 16 GiB (`17179869184`); the application pool remained 12 and processing concurrency one. No limits were increased to obtain the result.

Corpus SHA-256 is `299b9c14681924b1d635b9b0ce3d2c967cbb68b4ec0cfea01b8417665a2d4e2d`; processing input is `449705f69eefa75a4d9aa3a1e64ff08fb493d9fc711926ba72fa8c8a577840b6`; matching output is `644218f0a107cb13b6bd0d24a5b9e9973840a90d510a32f3831f6251933d4dab`.

For a fresh run use a local disposable PostgreSQL database with vector and trigram extensions available. Set `DATABASE_URL` privately to a loopback database with a name ending in `_test`. Set `TEST_PGDATA` to that test server's data directory. The sampler requires Linux, local access to its PostgreSQL parent PID and a shared PID namespace. Start with a clean shell, no inherited service settings, Node 24 and a checkout containing the baseline. The benchmark still reads `VIBE_*` test options.

```sh
set -eu
npm ci
cargo build --release --locked --workspace
test -n "$DATABASE_URL"
test -r "$TEST_PGDATA/postmaster.pid"
export VIBE_INTEGRATION_TESTS=1
VIBE_BENCH_POSTGRES_PID="$(head -n 1 "$TEST_PGDATA/postmaster.pid")" node scripts/benchmark-mixed.mjs
```

`--smoke` is a shorter harness check and is explicitly not acceptance evidence. Reconcile the documented 16-record policy before rerunning after changes to `saveBlocks`. The full benchmark refuses a changed measured source or worker binary. This experiment reduces the previously unrun mixed-API evidence gap, but does not accept broader PDF/upload/import or target-platform latency gates. Processor defaults remain unchanged.
