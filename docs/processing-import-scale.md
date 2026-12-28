# Durable import pipeline scale verification

The table below records the historical three-run experiment at `50cf425492aa04f323254e9be5562cfd310815a6`. Running the same workload on Ferae produces a new report. For current paired measurements see the [processing matrix](processing-matrix.md) and [performance report](architecture/performance.md).

This experiment exercises real upload assembly, durable research jobs, parsing, atomic source publication, structure and lexical enrichment for a synthetic Markdown library. It does not populate documents or source blocks directly with SQL. It is a functional scale and recovery experiment for one selected processor configuration, not a three-arm language performance comparison.

## Reproduction and boundaries

Use a dedicated local PostgreSQL test database and the workspace-built release worker. The example follows the [test database setup](backend-developer-guide.md) with Docker Compose. Use Node 24 and the [locked Rust toolchain](../rust-toolchain.toml) in a clean shell. Remove inherited database, credential and processor overrides. The driver uses `VIBE_*` test settings and the server prefers any explicit `FERAE_*` setting. No model credentials are needed.

```sh
npm ci
node scripts/test-v2-db.mjs
cargo build --release --locked --workspace
VIBE_INTEGRATION_TESTS=1 node --env-file=work/v2-tests/.env \
  --import ./scripts/env-test.mjs --import tsx scripts/benchmark-import-scale.ts \
  --processors rust --files 1000 --repeats 3
```

Each repetition creates a fresh process, isolated database schema and managed-file directory. The same deterministic input generator creates 1,000 separate Markdown files, each with 100 source blocks. Files include Chinese and emoji; content differs by file and block ordinal. The report retains input checksums, byte counts, application/runtime source identities, worker digest and processor configuration. Schema and managed files are removed after verification, including on a handled failure. Existing library data is never used.

The manifest is created through the production authenticated HTTP route using Fastify injection. Its idempotent replay and ten-page readback are verified. Upload bodies use production upload-store functions with two active callers and a single continuous leased assembly pump. This includes real disk writes, hash validation, reservation, publication and queue creation, but excludes browser behavior, socket transfer, HTTP rate-limit overhead and the upload route's timer cadence. No service resource limit is raised. The actual research worker runs one batch consumer with normal leases and source/structure/lexical publication.

`--processors rust` selects Rust for file assembly, text splitting and structural binding. The Markdown AST and Chinese tokenization stay in their existing TypeScript implementations. EPUB and PDF operations are not exercised by this fixture. `--processors legacy` is available as a separately recorded control; results must not be presented as a Rust improvement without running a comparable control.

Each full repetition includes one cancelled upload retried under the same batch item, one bad chunk rejected and successfully retransmitted, completed-receipt replay, and one graceful research-worker stop/restart while the queue is active. Fault-handling durations are recorded separately and remain included in the full elapsed time. This is not a fault-free throughput measurement, an operating-system crash test or a disk-full test.

The measured interval starts before manifest creation and ends only after all 1,000 parse jobs and 2,000 structure/lexical jobs succeed. Setup/migration, post-run receipt cleanup and subsequent evidence assertions are outside that interval. Cleanup uses repeated calls to the unchanged bounded production cleanup function and records its duration separately. Verification rehashes every original, compares every published index with the exact serialized source-block fingerprint, checks all per-document block counts and every block ID, confirms 100,000 lexical rows and 2,000 complete enrichment records, and reads final batch progress/search through authenticated APIs. No paid job is allowed to appear.

The parent samples the application and its processor descendants through Linux `/proc`, waiting 20 ms between scans. The report's `sampling_interval_ms` is this configured delay; traversal adds overhead, and the observed sampling density was about one sample per 48–50 ms. Peak RSS and CPU/physical-I/O deltas exclude the sampler and the external PostgreSQL/Docker processes. Short-lived children and between-sample peaks can be missed. These values are not total deployment memory or database CPU measurements. OS caches are not dropped. Three elapsed observations have a nearest-rank P95 equal to the largest observation, not a stable tail estimate.

## Results

All **three full-scale Rust repetitions passed** on 2026-11-17 UTC at application commit `50cf425492aa04f323254e9be5562cfd310815a6`. The [recorded results](processing-import-scale-results.json) retain every repetition, resource counter, stage median/P95 and input/source digest. A smaller calibration was run beforehand and is excluded from these three samples.

Each repetition processed **1,000 files / 110,600,000 original bytes / 100,000 source blocks**, completed 1,000 parse plus 2,000 structure/lexical jobs, and verified every original hash, source ID and exact index fingerprint. Each recovered one interrupted active attempt, retried one cancelled upload and rejected/retransmitted one bad chunk. There were no unexpected upload or durable-job failures and no paid jobs. Maximum observed concurrency was two active uploads and one running batch job. Cleanup released all reserved bytes and removed all three isolated schemas and their data directories; no benchmark/worker process remained.

| Repetition | Originals saved s | All source indexes observed s | Parse + structure + lexical complete s | Application + Rust peak MiB | Application + Rust CPU s |
|---|---:|---:|---:|---:|---:|
| 1 | 56.55 | 117.57 | 318.83 | 581.45 | 177.39 |
| 2 | 57.92 | 115.69 | 309.82 | 575.93 | 175.04 |
| 3 | 55.97 | 113.51 | 306.19 | 574.77 | 171.53 |

Median completion was **309.82 s**; three-sample P95/max was **318.83 s**. Graceful restart handling took 106–110 ms and is included in each total. Subsequent bounded receipt cleanup took 2.85–3.23 s and is excluded. Application/processor physical writes were 1.20–1.21 GiB per run; physical reads were 0–1.44 MiB. Low physical reads can reflect OS page-cache hits; these were not cold-cache runs. PostgreSQL schema relations occupied about 266–267 MiB after completion; its CPU, memory and disk I/O are excluded from the application counters.

The machine used Node 24.22.1, PostgreSQL 17.12, a four-CPU-equivalent cgroup and 16 GiB memory limit. The tested workspace release worker was SHA-256 `99d9136822bc28b1944285167b0c892f31ebd48b551befececcc90a96a2efdee`. The ordered input-hash-list checksum was `f9d88ef83a79ea523aef16abd126a75d1fba8c0d695837a71d44d474a7d4b718`, identical in all three runs. Other task benchmarks/builds were held during the measurement window; the host itself was shared.

This establishes repeatable service-pipeline scale and the stated recovery cases for the tested synthetic workload. It does **not** establish a Rust speedup, total deployment memory, browser-scale upload throughput or default-enablement acceptance. Current processor defaults remain `legacy`.

Browser refresh/reselection, permission revocation and publication races have separate functional tests. Sustained mixed-load interactive latency, disk pressure, machine crashes and target-platform installation remain distinct acceptance gates.
