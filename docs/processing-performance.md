# Processing performance: exploratory results

These are historical measurements for the specific worker and PDF engine builds listed below. Use the [Ferae comparison](architecture/performance.md) and [paired matrix](processing-matrix.md) for current processor choices. For the Linux service images and their validation commands see [isolated PDF deployment](../deploy/pdf/README.md).

The measurements do **not** justify changing the default processors. Rust did not beat equivalent optimized TypeScript elapsed time in the text, index-preparation or EPUB runs. The isolated PDF service used substantially less sampled memory, but its elapsed-time difference was small and variable. The subsequent [mixed-load experiment](processing-mixed-performance.md) also did not establish the required stable reading/search P95 guardrail. All processor defaults remain `legacy`.

The [recorded samples and summaries](processing-performance-results.json) retain the measured timings, CPU/I/O counters, binary/input fingerprints and source-report checksums. These are the completed runs with functioning process-tree RSS collection; earlier preliminary reports are excluded. Output compatibility is documented separately in the [fixed corpus report](processing-corpus.md).

## Environment and measurement

Both experiments ran on Linux x64 with Node `v24.22.1`, Intel Xeon Platinum 8573C and Rust release binaries. The host reported five visible logical processors and 18,882,662,400 bytes of memory; the container limits were **four CPU-equivalents** (`cpu.max = 400000 100000`) and **16 GiB** (`memory.max = 17179869184`). This was a shared host, not an exclusive benchmark machine. The PDF comparison additionally used CPU affinity `0-1` and a 1.5 GiB native-tool address-space limit. Results from the two experiments therefore should not be compared as equivalent machine allocations.

Resource collection reconstructs descendants through Linux `PPid` and samples the Node/Rust service plus its descendants at approximately 20 ms intervals. Reported RSS is the maximum sum of sampled resident bytes, not the largest single process. Short-lived children and between-sample peaks can still be missed. CPU and physical disk I/O counters are sampled cumulative process counters; a zero physical-read count can result from the OS page cache and does not mean no file data was read. The sampler itself runs outside the measured process tree. It adds overhead that is not included in the reported tree RSS/CPU.

For ordinary processing, each arm has one untimed warm-up, **20 warm operation samples** and **five fresh-process samples**. Warm operation time excludes startup and output-fingerprint checking; the fresh-process elapsed measurement includes startup and teardown. OS page caches were not dropped. Warm RSS/CPU/I/O cover the entire child lifetime, including the warm-up and all 20 operations, rather than one invocation. Nearest-rank P95 is used; with five fresh-process samples, P95 is simply the largest observation.

The processing baseline is `94661605f048356df7adb9c55a5c00b7e3f92135`; worker SHA-256 is `535b32affb4a7497413581bd3926db90446a17f0eeef0c011476d96a330a7ebe`. The three arms are pinned TypeScript helpers, equivalent optimized TypeScript helpers, and Rust through the actual TypeScript adapter/stdio protocol. `Intl.Segmenter` and normalization remain TypeScript in all index-preparation arms. This workload prepares in-memory records; it does not measure PostgreSQL publication or search.

That measured worker was built with `cargo build --release --locked -p vibe-processing-worker` alone. Building the worker and PDF service together unifies Axum's `serde_json/raw_value` dependency feature; with unchanged Rust sources and Cargo lockfile, the earlier tested/package-selected candidate has SHA-256 `99d9136822bc28b1944285167b0c892f31ebd48b551befececcc90a96a2efdee`. The earlier fixed-corpus comparison, mixed-load experiment and service import scale use that candidate. The unloaded timings here retain the actual `535b32…` input identity; they were not relabeled as measurements of the different binary.

The final compact-transport runtime `5149d132e130004c81747ff0e5299f76ffa10d85` uses worker `2f781044…` and has a new exact-output corpus result and comprehensive functional tests. It has **not repeated this performance matrix**. The earlier measurements below do not establish its performance; see the [delivery ledger](rust-processing-delivery.md) for the final binary and acceptance status.

| Input | Size / coverage | SHA-256 |
|---|---|---|
| Synthetic Unicode text for split/index preparation | 947,712 UTF-16 units | `449705f69eefa75a4d9aa3a1e64ff08fb493d9fc711926ba72fa8c8a577840b6` |
| Gutenberg Alice EPUB | 189,251 bytes; 99 extracted blocks | `8920c32185106b53e7a87c101b7908193ce1ad00048ee77e0aa60f2fa2dbf4ae` |
| Generated PDF boundary fixture | 2,147,483,648 bytes; 256 pages | `6729e844b042b00328c87f300151c8092ff36dc086e1c4c38ddc5b20e3ff8cf2` |

## Text, index preparation and EPUB

All three arms produced the same output fingerprints within each workload. Timing and resource results are observations, not validated speedup claims.

| Workload | Arm | Warm median ms | Warm P95 ms | Warm process-tree peak MiB | Fresh-process median ms |
|---|---|---:|---:|---:|---:|
| Split | Baseline TS | 1.20 | 3.08 | 70.44 | 774.47 |
| Split | Optimized TS | 3.69 | 8.11 | 69.43 | 297.95 |
| Split | Rust | 24.12 | 51.87 | 100.00 | 449.97 |
| Index preparation | Baseline TS | 263.53 | 759.68 | 279.91 | 1,051.97 |
| Index preparation | Optimized TS | 88.48 | 268.99 | 289.07 | 751.21 |
| Index preparation | Rust | 93.15 | 152.03 | 251.02 | 1,301.24 |
| EPUB extraction | Baseline TS label | 56.75 | 130.14 | 106.47 | 455.47 |
| EPUB extraction | Optimized TS label | 16.51 | 25.62 | 103.54 | 1,054.65 |
| EPUB extraction | Rust | 79.54 | 138.82 | 77.67 | 429.38 |

The two EPUB TypeScript labels execute **the same parser, helper path and algorithm**. Their warm medians differ by more than threefold, and the fresh-process ordering reverses. This is direct evidence of substantial run-to-run variation. It is not evidence that the “optimized” label improved EPUB parsing. The arms run in separate processes on a shared host; these results need repetition on a quiet fixed-resource machine before attributing differences to implementation.

Rust's index-preparation median was 5.28% slower than optimized TypeScript, with 13.17% lower sampled warm peak RSS. Rust EPUB extraction showed 24.98% lower sampled warm peak RSS, but much higher warm elapsed time in this run. The EPUB memory observation is promising and passes the numerical 20% threshold for this narrow sample; variation, corpus breadth and mixed-load behavior remain unverified. It does not meet the full default-enablement gate. Split processing increased both elapsed time and memory. All 20 warm and five fresh-process samples per workload/arm completed without a reported failure.

Rust's file-backed protocol is part of these measurements. It generated approximately 38 MiB of sampled physical writes over each 21-operation warm split/index burst; the TypeScript arms reported none. These costs should remain visible when comparing the complete processing layer rather than the Rust loop in isolation.

## PDF service: three full 2 GiB repetitions per arm

The PDF comparison rotates arm order and performs **three complete 2 GiB runs per arm**, nine successful runs total. It compares the TypeScript service with its 64 KiB stream default, the same TypeScript source with 256 KiB stream buffering, and the Rust service with a 256 KiB `BufWriter`. The same Poppler algorithms and single native-tool queue policy are used. The Rust binary SHA-256 is `742eafb965e436d2ca94d4f4828fd574e1c0303ce0c09d400198d5404f458d20`; TypeScript source SHA-256 is `fbff8e9ec23f6079701e021f1bc468f5e5244d13405f4e664e739ec709f2bd8d`.

The recorded TypeScript hash predates the later optional engine-build identity fields and configuration. That patch adds identity metadata/headers for managed legacy images; it leaves parsing, hashing, streaming buffers and queue algorithms unchanged. The stored measurements and source hashes remain the actual benchmark inputs, rather than being relabeled as a new run of the later source.

Each full run uploads and verifies the generated boundary fixture, reads its metadata, and retrieves text and image outputs for the first and last pages. It does **not** render all 256 pages. Services start with fresh application storage; OS caches remain warm. This is a boundary/transfer workflow, not a full-library import benchmark.

| Arm | Total median s | Total min–max s | Sampled peak RSS median MiB | RSS min–max MiB | Native child wall median s | Transfer/wrapper/queue residual median s |
|---|---:|---:|---:|---:|---:|---:|
| TS, 64 KiB | 30.249 | 21.527–41.454 | 109.37 | 98.54–113.08 | 0.547 | 29.702 |
| TS, 256 KiB | 28.870 | 18.940–52.880 | 142.27 | 136.82–144.86 | 0.741 | 28.129 |
| Rust, 256 KiB | 28.290 | 19.760–32.363 | 33.32 | 32.89–33.89 | 0.504 | 27.786 |

Compared with the buffer-matched TypeScript arm, Rust reduced median sampled process-tree peak RSS by **76.58%**, with non-overlapping observed RSS ranges. Median elapsed time improved by only **2.01%**, far below the requested 20% timing threshold and amid heavily overlapping timing ranges. No speedup claim follows from this run. All arms reported a zero failure rate across their three repetitions. With three observations, the reported full-run P95 is the maximum and is not a stable tail-latency estimate.

Native child wall time is recorded separately from the residual `total − native`. The residual includes HTTP transfer, streaming/hashing, service bookkeeping and any queue wait; it is not a direct measurement of pure wrapper CPU time or standalone queue latency. Requests here are sequential, so queue contention and a full page-cache workload were not measured. Poppler's existing work is not credited as a Rust improvement. Sampled I/O was roughly 2 GiB of writes per full run and zero physical reads, consistent with a warm OS cache; exact CPU ticks, observed descendant counts and byte counters are retained in the JSON.

Each repetition additionally collects 20 warmed metadata requests and five cold metadata requests, yielding **60 warm / 15 cold metadata samples per arm**. Warm requests reuse the large document's cached metadata without launching Poppler. Cold requests use distinct small fixture PDFs, and timing starts **after their upload**; they are not another set of 2 GiB transfers or fresh service startups.

| Arm | Warm metadata median / P95 ms | Cold small-fixture metadata median / P95 ms |
|---|---:|---:|
| TS, 64 KiB | 1.23 / 17.36 | 42.49 / 55.63 |
| TS, 256 KiB | 3.98 / 24.87 | 56.12 / 213.98 |
| Rust, 256 KiB | 0.92 / 7.68 | 31.01 / 42.69 |

The native engine measured here was host Poppler **25.03.0**. The deployment image locks Poppler **22.12.0**. These measurements do not establish performance of that deployed image or its fonts, nor Windows/macOS behavior. Native sandbox and installation acceptance remain separate from this shared-host experiment.

## Acceptance status and reproduction

| Required gate | Status |
|---|---|
| Matching output identities and locators | Passed for the separately recorded fixed corpus and functional integration cases |
| At least 20% runtime or total-memory improvement beyond variation | PDF sampled memory improvement observed; processing/EPUB results remain exploratory; no default accepted |
| Reading and search P95 regression no greater than 10% under mixed load | **Measured, not accepted** for the candidate: [24-run comparison](processing-mixed-performance.md) includes cold/repeat-level regressions above 10%, despite favorable pooled warm results. |
| 1,000-document / 100,000-block service import batch, at least three repetitions | **Passed three repetitions** at `50cf4254` / worker `99d913…`; [scale report](processing-import-scale.md). Actual durable uploads/parse/publication/enrichment, one Rust configuration; not a language speedup comparison. |
| Batch failure/restart and disk-pressure measurements | Checksum rejection/retransmission, cancelled-upload retry and interrupted-worker recovery passed at scale. Physical disk exhaustion and complete browser/socket/rate-limit scale remain **not run**. |
| Ordinary processing measurements using the jointly built worker binary | Worker `99d913…` was measured in mixed load and service import scale. The original three-arm unloaded microbenchmarks above still use worker-only `535b32…`; they were not relabeled. |
| Final compact-transport worker `2f781044…` performance and full-scale repeat | **Not run**; final functionality/compatibility passed, with all processor defaults still legacy. |
| Target-platform installer and distribution performance | **Not run** |

All modules therefore retain the legacy default. A numerical memory improvement in an isolated service does not waive compatibility, interactive-latency or deployment validation. No resource limit was raised to obtain these results.

To run this workload again, use a quiet Linux host with the pinned corpus, recorded engine versions and a checkout containing PR #5. Use Node 24 and a clean shell without processor overrides. Preserve any previous report before reusing its path.

```sh
npm ci
node scripts/processing-corpus.mjs --fetch
cargo build --release --locked -p vibe-processing-worker
VIBE_BENCH_EPUB=work/processing-corpus/alice-11.epub node scripts/benchmark-processing.mjs
cargo build --release --locked -p vibe-processing-worker -p vibe-pdf-service
taskset -c 0-1 node scripts/benchmark-pdf-service.mjs --repeats 3 --report work/pdf-verification/comparison-three-arm.json
```

Keep the resulting raw reports and their fingerprints. Re-run interactive P95 and full-scale batches before proposing any default switch. Do not interpret process-cold or application-cold labels as an OS-cache-cold experiment.
