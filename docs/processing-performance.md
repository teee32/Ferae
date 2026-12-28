# Processing measurements

Keep the five processor settings at their TypeScript defaults until the workload under consideration passes compatibility, latency and resource checks. See the [module comparison](processing-matrix.md) and [service measurements](architecture/performance.md) for broader workloads.

## Measure the current checkout

From the root with Node 24 and the [pinned toolchain](../rust-toolchain.toml), run both processors against identical UTF-16 text and a generated EPUB. The corpus step is offline once dependencies are installed.

```sh
npm ci
cargo build --release --locked -p ferae-processing-worker
node scripts/processing-corpus.mjs --local
FERAE_BENCH_EPUB=work/processing-corpus/turbine.epub node scripts/benchmark-processing.mjs
```

The driver uses one processing slot, one untimed warm-up, 20 timed operations and five new processes per group. It rejects differences in input and output digests across processors or cache conditions. The JSON report in `work/benchmarks/processing/report.json` includes samples, checkout state, source hashes and the actual worker hash. Copy the report before a new run. Process-tree CPU, RSS and physical I/O are Linux-only and appear as null elsewhere.

Omit `FERAE_BENCH_EPUB` to run only text operations. To include a complete book, prepare the [public corpus](processing-corpus.md) and select `work/processing-corpus/alice-11.epub`. An optional `--reference DIRECTORY` runs a third TypeScript arm using the text helpers and EPUB parser from a trusted, clean Git checkout with its own dependencies. The reference must expose the same parser API. The driver checks the reference before and after the run.

A local development run on macOS arm64, Apple M3 Max, 64 GiB, Node 24.24.0 produced the following timings. The working tree had edits. This small, single-host observation checks the harness and carries no release performance guarantee. The Rust adapter and TypeScript path produced identical output hashes in all three groups.

| Operation | TS warm P50 / P95 ms | Rust warm P50 / P95 ms | TS fresh process P50 ms | Rust fresh process P50 ms |
| --- | ---: | ---: | ---: | ---: |
| Split 947,712 UTF-16 units | 0.88 / 0.94 | 7.88 / 8.47 | 99.16 | 113.85 |
| Prepare index records | 28.67 / 32.40 | 34.05 / 37.13 | 127.84 | 141.78 |
| Extract 1,969-byte EPUB | 0.23 / 0.38 | 10.21 / 11.72 | 90.02 | 104.76 |

## Earlier Linux experiments

Both experiments ran on Linux x64 with Node `v24.22.1`, Intel Xeon Platinum 8573C and Rust release binaries. The host reported five visible logical processors and 18,882,662,400 bytes of memory; the container limits were **four CPU-equivalents** (`cpu.max = 400000 100000`) and **16 GiB** (`memory.max = 17179869184`). This was a shared host, not an exclusive benchmark machine. The PDF comparison additionally used CPU affinity `0-1` and a 1.5 GiB native-tool address-space limit. Results from the two experiments therefore should not be compared as equivalent machine allocations.

Resource collection reconstructs descendants through Linux `PPid` and samples the Node/Rust service plus its descendants at approximately 20 ms intervals. Reported RSS is the maximum sum of sampled resident bytes, not the largest single process. Short-lived children and between-sample peaks can still be missed. CPU and physical disk I/O counters are sampled cumulative process counters; a zero physical-read count can result from the OS page cache and does not mean no file data was read. The sampler itself runs outside the measured process tree. It adds overhead that is not included in the reported tree RSS/CPU.

For ordinary processing, each arm has one untimed warm-up, **20 warm operation samples** and **five fresh-process samples**. Warm operation time excludes startup and output-fingerprint checking; the fresh-process elapsed measurement includes startup and teardown. OS page caches were not dropped. Warm RSS/CPU/I/O cover the entire child lifetime, including the warm-up and all 20 operations, rather than one invocation. Nearest-rank P95 is used; with five fresh-process samples, P95 is simply the largest observation.

These earlier runs compared reference TypeScript, optimized TypeScript and the Rust adapter with file-backed transport. All index-preparation arms used TypeScript normalization and `Intl.Segmenter`. These figures exclude PostgreSQL publication and search. Building the worker alone or together with the PDF service can change its digest through Cargo feature unification. Retain the exact build command and binary digest for each new comparison.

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

The native engine measured here was host Poppler **25.03.0**. The deployment image at the time used Poppler **22.12.0**. These measurements do not establish performance of that deployed image or its fonts, nor Windows/macOS behavior. Native sandbox and installation acceptance remain separate from this shared-host experiment.

## Recheck PDF service boundaries

Follow the [PDF service requirements](../deploy/pdf/README.md) on Linux with enough disk for the 2 GiB fixture and service output. Select CPUs available to your process. Preserve a separate report and engine identity for each run. The test exercises three service variants with shared native dependencies.

```sh
cargo build --release --locked --workspace
mkdir -p work/pdf-verification
taskset -c 0-1 node scripts/benchmark-pdf-service.mjs --repeats 3 --report work/pdf-verification/comparison-three-arm.json
```

Compare the [large-file measurements](architecture/large-files.md) and [mixed reading and search results](processing-mixed-performance.md) before drawing conclusions about end-to-end resource use or reader latency. Cold-process runs retain operating-system caches.
