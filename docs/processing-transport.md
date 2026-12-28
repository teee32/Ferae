# Local processing transport

The measurements below use the historical commits in each section. For current Ferae defaults and the comparison using one release, see the [processing configuration](processing-protocol.md) and [performance report](architecture/performance.md).

The Node host continues to own the durable job, selected processor, source identity and publication fence. The Rust worker runs one request at a time in its own process. The [protocol](processing-protocol.md) keeps its engine and algorithm identities. The new capability changes how an existing operation gets its bytes.

## Where the writes came from

The reference was `a9e1be1baf9238c8eb42233776da84826097791b`. Its paired import used 1,000 synthetic Markdown originals, 100,000 blocks, two upload callers, one batch consumer, one processor slot and two application CPUs. The measured pipeline included restart and fault handling. It excluded PostgreSQL resources.

| Median of three batches per arm | TypeScript | File-backed Rust combination |
| --- | ---: | ---: |
| All originals saved, s | 54.72 | 61.03 |
| All source indexes observed, s | 135.20 | 146.48 |
| Complete, s | 307.95 | 385.67 |
| Files/s | 3.25 | 2.59 |
| App process tree CPU, s | 136.89 | 177.14 |
| App process tree peak RSS, MiB | 520.98 | 508.72 |
| App process tree writes, MiB | 220.34 | 706.17 |
| Median parse job within each batch, ms | 121.50 | 130.66 |
| Median structure job within each batch, ms | 94.82 | 137.92 |
| Median lexical job within each batch, ms | 54.64 | 60.77 |

The Rust arm selected file assembly, splitting and structure binding together. The per-job figures include work outside the kernels. The three batches cannot isolate the effect of a particular module. The sampler observed two distinct application processes in each Rust trial. The Node pool already reused a worker.

Each 110,600-byte sample has 110,000 UTF-16 units. The old split request wrote another 220,000 bytes. Structure binding wrote an additional UTF-16 pool, a JSON manifest and a result file. Even small metadata entries yielded to the event loop, and each distinct entry incurred a separate asynchronous write. The adapter encoded distinct strings once to deduplicate them and again to store them. This is separate from the SHA-256 check on the original.

## Bounded transport and compatibility

- The new worker advertises `pipe_input_v1` in the `transports` array of its ready message. Each source or manifest frame and the optional structure string-pool frame have independent 1 MiB limits. The host can queue at most 32 requests across 1–8 worker slots. Only an active slot prepares a source encoding. The initial slot count remains one. A current-thread Tokio scheduler handles control and a separate blocking task runs the kernel.
- Direct requests that fit the pipe skip scratch directories. Prepared requests still own a unique private directory for their result files. The host can send a small manifest with a large file-backed pool, or the reverse. With an older executable the adapter uses files for both. Required operation capabilities and engine versions remain mandatory.
- For a larger split request, Node writes exact UTF-16LE units in 64 KiB chunks while hashing them. Rust hashes the raw file bytes and converts each aligned read into its single source vector. This removes the full expanded copy in Node and the second full input vector in Rust. Offsets still count ECMAScript UTF-16 units, including isolated surrogates. The rightmost eligible split point is searched from the end of the window, retaining the two-character lookahead.
- The structure adapter uses exact short keys below 64 code units and SHA-256 hex keys of length 64 for larger strings. The key lengths are disjoint. The pool keeps every required full-content digest. It coalesces writes, shares nested quote slices, yields periodically and spills to an exclusively created file when necessary. The kernel still compares source slices, checks hierarchy and returns indexes into the supplied block order. Node uses the original block IDs and checks every span.
- With `inline_rows_v1`, small structure results keep a maximum 64 KiB JSONL prefix in the worker. On overflow the worker writes this prefix once and then streams subsequent rows to the original synced file. Otherwise the manifest contains the complete prefix, byte length and SHA-256, well below the frame budget even after JSON escaping. The host verifies the whole result artifact before reading rows. Complete rows can be parsed in the read buffer. Rows crossing read boundaries are joined once, within the existing per-record limit. File descriptors remain fenced through the final verification. Publication still requires the caller's authorization, current revision, lease and source fingerprint.
- For one upload chunk the Rust assembler independently compares one computed SHA-256 to both expected digests. Multi-chunk uploads retain per-chunk and aggregate hashes. The destination uses exclusive creation and `sync_all`. File-backed pools and result files retain their existing sync calls. Pipe inputs are recomputable and never serve as originals, published indexes or recovery records.
- A cancelled, failed or timed-out call cannot publish a partial result. The host sends a cancellation line after the bounded payload, kills an unresponsive child after two seconds, and cleans up attempt files in a `finally` block. The next call may restart the same worker version. Neither invalid bytes nor a failure triggers an implementation switch.

## Reproducing a local comparison

Prepare two clean checkouts, the candidate in the current directory and the reference in `../reference`. Use Node 24 and a clean shell without inherited service or processor settings. The probe reads `VIBE_PROCESSING_WORKER`. Store reports outside both checkouts so redirection does not mark the source as modified. Run the probe serially. No database, endpoint or real user document is required.

```sh
set -eu
out=$(mktemp -d)
(cd ../reference && npm ci && cargo build --release --locked -p vibe-processing-worker)
npm ci
cargo build --release --locked -p vibe-processing-worker
VIBE_PROCESSING_WORKER="$PWD/target/release/vibe-processing-worker" \
  node --import tsx scripts/profile-transport.ts --samples 20 > "$out/candidate.json"
VIBE_PROCESSING_WORKER="$PWD/../reference/target/release/vibe-processing-worker" \
  node --import tsx scripts/profile-transport.ts --samples 20 --source ../reference > "$out/reference.json"
VIBE_PROCESSING_WORKER="$PWD/target/release/vibe-processing-worker" \
  node --import tsx scripts/profile-transport.ts --diagnostics --samples 20 > "$out/diagnostic.json"
```

The probe fixes the first input from `benchmark-import-scale.ts` and validates its SHA-256. It compares the exact order, text, spans and IDs from the TypeScript and Rust implementations and checks the assembled file byte for byte. The assembly case measures the Rust adapter. The TypeScript upload path remains part of the durable import benchmark. Use `--blocks 1000` for a larger input or `--operation structure-rust` to isolate a module. Keep diagnostic, system call tracing and uninstrumented runs separate.

The probe records one excluded warmup per operation, raw elapsed and Node CPU samples, between-call RSS and Linux process counters. Worker CPU has tick granularity. Linux process I/O deltas span the warm loop, including the verification reads. Read and write calls include pipes and sampling. Reported storage bytes come from `/proc/<pid>/io`, so cached reads and cancelled writeback affect the interpretation. RSS samples between calls can miss transient peaks. GC and event-loop measurements apply to the loop. A zero-sample histogram is left empty. The microbenchmark does not establish a mixed-load processor default.

## Optional instrumentation

An internal observer may subscribe to `node:diagnostics_channel` on `vibe.processing.transport`. Messages contain `operation`, `phase`, `elapsedMs` and, when available, `cpuMs`, `bytes`, `files`, `inline` or `reused`. The host forwards only known numeric worker timings. No input text, local path, credential or user ID is required.

| Phase | Measurement boundary |
| --- | --- |
| `queue`, `start`, `scratch` | Local slot wait, handshake or reuse, attempt directory creation |
| `prepare` | Host preparation, including the following input phases |
| `utf16`, `utf16_file` | In-memory encoding, or combined streamed encoding, hashing and writing |
| `strings`, `strings_sync`, `manifest` | Pool construction including sync if spilled, sync subset, metadata serialization |
| `input_write`, `input_hash` | File write when needed, request digest |
| `ipc` | Sending the request through receipt and validation of the terminal frame, including worker time |
| `rust_input`, `rust_decode` | Native verified input load, optional separate inline UTF-16 conversion. File-backed conversion is part of the read |
| `rust_kernel` | Timed operation call. The binder includes metadata and string-pool checks. Assembly includes chunk I/O and hashing. Row callbacks and assembly sync are excluded |
| `rust_output`, `rust_sync`, `rust_other` | Native result encoding and queueing including scratch writers, separate assembly sync and remaining native time |
| `consume`, `rows_verify`, `strings_verify` | Host consumption including row and pool verification, followed by the two verification subsets |
| `cleanup` | Attempt-directory removal |

The nested phases overlap. Node CPU is process-wide. The native timings are wall times, and the pipe transfer can overlap active host tasks. Use the end-to-end result and the per-module distributions separately. A default change still needs the full compatibility checks, a measured 20% improvement beyond noise and at most 10% regression in reading and search P95 under equal load.

## Same-core transport measurements

Linux, Node v24.22.1, CPU affinity 4, one Rust slot. The same probe ran serially on clean worktrees. The reference above used the original worker. The adapter at `374fddf2326fb88edb5cb05b0ed40c71ea3b489f` used the unchanged Rust release built at `f850ea27b57433b6859387befe3d4d54ae6f280c`. The input was file 0 of the import fixture. Every output digest matched across versions. The TypeScript, decoding and AST rows below are unchanged controls.

| 100 blocks, 20 warm calls each | Reference P50 / P95, ms | New P50 / P95, ms | Node CPU P50, ms, old → new | Storage written per call, KiB, old → new |
| --- | ---: | ---: | ---: | ---: |
| `decode` | 0.25 / 1.34 | 2.06 / 4.09 | 0.26 → 2.08 | 0.0 → 0.0 |
| `encode` | 0.11 / 0.32 | 0.11 / 0.67 | 0.12 → 0.11 | 0.0 → 0.0 |
| `ast` | 83.11 / 209.21 | 92.34 / 205.13 | 82.25 → 91.66 | 0.0 → 0.0 |
| `tokenize` | 11.27 / 14.12 | 10.31 / 14.29 | 11.29 → 10.33 | 0.0 → 0.0 |
| `split-ts` | 0.19 / 1.07 | 0.24 / 1.32 | 0.19 → 0.25 | 0.0 → 0.0 |
| `split-rust` | 4.14 / 9.16 | 2.88 / 7.84 | 2.21 → 1.10 | 216.0 → 0.0 |
| `structure-ts` | 0.41 / 3.27 | 0.45 / 3.98 | 0.43 → 0.46 | 0.0 → 0.0 |
| `structure-rust` | 33.25 / 56.13 | 9.43 / 24.76 | 29.75 → 7.41 | 272.0 → 0.0 |
| `assembly-rust` | 3.15 / 8.56 | 1.98 / 4.29 | 1.18 → 0.48 | 116.0 → 112.0 |

The unchanged decode control varied from 0.25 to 2.06 ms at the median and the AST control also moved. That variation limits timing attribution from a single pair of runs. The three Rust adapter rows include transport and validation. The TypeScript split and bind controls call in-process implementations. Assembly writes and syncs a destination in both Rust versions. These measurements cover one synthetic document type and leave processor defaults unchanged.

A separate 100-call structure-only run measured P50 / P95 / P99 of 31.39 / 84.96 / 163.99 ms on the reference and 8.98 / 53.23 / 98.81 ms on the new adapter. Between-call process-tree RSS peaks were 91.5 and 89.2 MiB. The 1,000-block spill case measured 252.42 / 529.47 ms and 110.99 / 148.62 ms for P50 / P95 over just five calls. In this small sample P95 equals the maximum.

Across the 100 structure calls the Linux process CPU counters, including verification and sampling, fell from 3,360 to 1,670 ms for Node and from 330 to 200 ms for Rust. Storage writes dropped from 27,852,800 bytes to zero. The worker still reported 26,275,300 logical input bytes, including frame headers. The pipe moves those bytes without allocating storage blocks for the intermediate files. The new run still had a 143.26 ms maximum.

In an earlier 20-call run with the original binary, the host with batched pool writes had a structure median of 15.41 ms compared with 30.18 ms for the original host. In a later cross-check the reference measured 32.60 / 45.80 ms. The old host with the new binary measured 31.85 / 47.84 ms and the new host with the old binary measured 17.05 / 38.55 ms. Both new components before the final decoding change measured 11.24 / 61.73 ms, a P95 regression. That version also took 159.85 ms at the 1,000-block median, slower than the earlier batched host with the original binary at 137.09 ms. The final host avoids recursively copying every scalar in ordinary structure rows. It keeps the cooperative visitor for possible string references, escaped keys and large records. Long span lists still yield and every span is checked against the original.

Separate diagnostic runs observed the following boundaries.

- The 100-block structure request sent 232,636 pool bytes and 29,622 manifest bytes, then verified 8,480 bytes of JSONL. Host preparation, IPC and consumption medians were 3.51, 1.87 and 1.34 ms. Within IPC the measured binder call took 0.34 ms. The whole invocation median was 7.78 ms.
- The timed native split call took 0.09 ms of a 2.08 ms adapter median. Assembly sync took 0.95 ms of 2.22 ms. At 1,000 blocks structure result consumption went from 44.64 ms before the decoding change to 38.50 ms after it.
- A separate Linux `strace -f -c` structure-only run included startup, one warmup and five calls. It counted 3,862, 290 and 211 `write` calls for the reference, the batched host with the old binary and the final pair. The corresponding `fsync` counts were 12, 12 and 0. Only small recomputable artifacts stay in the pipe. File-backed pools and result rows retain their syncs.

Diagnostics also showed tail variation. In the final 20-call structure diagnostic there were six GC events totaling 45.47 ms and event-loop P95 was 12.54 ms. The largest of five diagnostic spill calls took 367.27 ms. A single large outlier and overlapping intervals cannot isolate its cause.

Raw samples, cross-version runs, diagnostic events, traced syscall summaries and reproduction commands are grouped in the separate `transport-results` evidence directory. The probe records source, worker, script and input hashes. No HTTP, sustained import, lease contention, interactive latency or PostgreSQL measurements are part of this comparison.
