# Ferae processing protocol 1

The API owns authorization, persistent queues, lease fencing, database credentials and publication. The Rust subprocess receives no database/model credentials. Its sanitized environment contains only OS executable, locale and temporary-directory variables. All source and scratch paths must resolve beneath its managed `--root`; files are never extracted to archive-provided filesystem paths.

## Engines and durable plans

The server reads [processor settings](../server/processing/config.ts) through the [environment adapter](../server/environment.ts). Use the canonical `FERAE_*` settings for deployments and tests. Existing plans pin their protocol and algorithm IDs independently of the executable name. See the [migration guide](migration/branding.md) for configuration aliases.

`ferae-processing-worker --root DIRECTORY` announces protocol `1`, engine `vibe-processing-1` and operations in a `ready` line. A version mismatch fails the request; there is no implicit parser fallback. `FERAE_PROCESSING_WORKER` names the installed binary. `FERAE_PROCESSING_ROOT` defaults to `DATA_DIR` (or `./data`).

`FERAE_TEXT_PROCESSOR`, `FERAE_EPUB_PROCESSOR`, `FERAE_STRUCTURE_PROCESSOR`, `FERAE_FILE_PROCESSOR` and `FERAE_PDF_TEXT_PROCESSOR` independently select `legacy` or `rust`; all default to `legacy` until compatibility and measured performance gates pass. PDF has its separate internal HTTP service; `pdf_text` selects only the per-page Poppler bbox XML/text/source-block converter. PDF.js is unchanged. Migration 017 adds a durable `processing_plan` to research jobs and upload sessions; enqueue stores protocol, Rust engine, legacy algorithm version and all module selections before a job waits in the queue. Upload creation pins its assembly plan. Migration 018 fills existing NULL plans and database defaults with explicit legacy choices, without changing timestamps, enqueuing work or processing data. Legacy NULL rows encountered during a claim also use legacy, never the current environment. Retried/interrupted work retains the plan. New jobs adopt new configuration. Existing protocol-1 plans without `pdf_text` retain `legacy`, even if the environment now selects Rust. An unavailable stored version fails explicitly. Existing jobs are not reprocessed by migration.

`FERAE_PROCESSING_SLOTS` defaults to 1, allows 1–8 long-lived executors, and must be increased only after mixed-load tests. There is one active request per process and at most 32 active/queued calls across the pool. This is bounded execution buffering, not a second persistent queue. Upload's two-file user limit, global write limit and lease remain unchanged.

## Wire contract

Control messages on stdin and all replies on stdout are UTF-8 newline-delimited JSON. Each frame is at most 1 MiB. Stdout is protocol only. The host drains stderr separately and never copies it unfiltered into business logs. Protocol 1 supports attempt-specific manifest and UTF-16LE input files. A worker can also advertise `"transports":["pipe_input_v1","inline_rows_v1"]` in its ready message.

```json
{"protocol_version":1,"engine_version":"vibe-processing-1","request_id":"uuid","operation":"split_utf16","attempt":2,"source_fingerprint":"input-file-sha256","source_identity":"immutable-revision-sha256","input":"/managed/.processing-random/input"}
```

With `pipe_input_v1`, the JSON line can specify `input_bytes` in place of `input`. Exactly that many uninterpreted bytes follow the LF, including zero for an empty input. Only `bind_structure_artifacts_v1` can add a second binary frame, `strings_bytes`, following the input or, for a file-backed manifest, the LF. Each binary length must be an integer in 0–1,048,576. A pipe-backed string pool has an empty artifact path and its own length and digest inside the verified manifest. Pipe-backed manifest operations that produce artifacts require `output_directory` to be a managed `.processing-*` child of the root. File-backed manifests keep using their parent directory.

An older worker receives the original file contract. Older clients can keep sending file requests. The host chooses the transport independently for each input before sending the request. Oversized inputs use files, with no change to algorithm limits or the pinned processing plan. The host writes a complete bounded request before any cancellation line. Invalid framing or premature EOF closes the connection. A digest failure rejects the attempt without retrying another transport or processor. See [transport details and measurement](processing-transport.md).

For a single private, flushed upload chunk on Linux, an `assemble` manifest may include `verified_chunk_v1`. It carries decimal strings for `dev`, `ino`, `mtime_ns` and `ctime_ns` to avoid losing precision in JavaScript. The upload host holds the file descriptor and upload lock. A worker supporting the extension checks the file identity around its bounded read, verifies the chunk and whole-file digests and lengths, and returns the same identity with the ordinary header and digest. The host checks that acknowledgement, the header and the original path again before moving the chunk, then checks the installed file and syncs the asset directory. The move changes ctime.

A worker that ignores the optional field writes and syncs the usual separate output. Only this ordinary reply permits installing that output. A failed check or a malformed acknowledgement rejects the attempt. Both paths run the pinned native processor and keep the same lease, authorization, recovery and publication checks. Multi-part uploads use the ordinary assembly output.

`source_fingerprint` hashes the exact manifest or source bytes and is checked before execution. EPUB tasks take their expected original-file SHA-256 from the pinned revision identity (and cross-check an explicitly supplied revision hash); a fresh file hash is used only for direct fixture/benchmark calls without a revision. Rust Markdown/TeX preparation verifies the original byte buffer before decoding, and Rust structure preparation verifies its original source before constructing ranges. A same-size changed original fails with `source_changed` before any result publication. `source_identity` identifies the immutable business source, separately from its encoded processing manifest. The API passes the actual durable attempt. Every response echoes protocol, engine, request ID, attempt and both fingerprints. They are validated before accepting any output.

Responses contain `kind`, monotonically increasing `sequence` (starting at 0), and `payload`:

- `progress`: `{stage:"processing",fraction:0}`; subsequent operation-specific progress can be added within the same bounds.
- `batch`: one bounded logical payload, usually an array of rows.
- `fragment`: `{text,final}`; ordered UTF-8-safe fragments of one logical payload's JSON. Fragments cannot interleave with another payload. Large chapter ranges use these frames; an entire book is never one wire JSON message.
- `complete`: `{count,batch_count,result_count,result_sha256}`. `count` is operation-specific (EPUB source blocks; other operations result records). `batch_count` counts preceding wire frames including progress/fragments. `result_count` counts logical rows, and SHA-256 hashes each logical payload's compact JSON followed by one LF. The host validates sequence, logical count and digest before returning results to publication. A host with a transport diagnostics subscriber and a supporting worker also requests `diagnostics: true`. A supporting worker can include a numeric `timings_ns` map in `complete`, outside the result payload and its digest.
- `error`: `{code}`; terminal for this request, with no result publication. It need not continue the successful sequence. Errors contain no original text or local path.

With `inline_rows_v1`, the structure adapter can request `inline_rows: true`. The worker may return up to 64 KiB of complete UTF-8 JSONL in `rows.inline_utf8` instead of `rows.path`. The manifest still carries the byte length and SHA-256. The host rejects unsolicited inline rows even with a valid digest. It also rejects ambiguous paths, invalid lengths, altered content and excess rows. A result that outgrows the bounded prefix streams into an attempt file. A client that omits this flag always receives the file representation.

The event channel holds at most one frame and stdout writes are awaited: pipe pressure propagates to the kernel. Ordinary inline results retain a 128 MiB cumulative wire budget. EPUB and structure use capability-versioned artifact operations instead: the worker emits one small completed manifest containing each artifact's location or inline rows, byte size and SHA-256. The host verifies every artifact before exposing any row, then decodes one bounded JSONL record at a time. Each EPUB row is at most 64 KiB; each structure row is bounded at 16 MiB by its existing maximum 100,000 source spans. These are disk-record bounds; stdout frames remain at most 1 MiB.

Shared source strings are stored as exact UTF-16LE in an attempt-owned pool. References carry a byte offset and UTF-16-unit length; repeated strings, including book headings, share storage and decoded identity. Large text is never a giant JSON string or numeric array. Paths must resolve inside the current attempt directory, references must fit the verified file, and malformed, missing, odd-length UTF-16, tampered or escaped artifacts fail before publication. The host checks the opened descriptor’s identity, link count, size and timestamps. It hashes the whole file against the manifest before consumption, authenticates each page against that initial scan before decoding and checks the whole file again before publication. This also detects equal-length rewrites on filesystems that defer timestamp changes. IO errors become structured errors without local paths. The host keeps the directory through result consumption and removes it on success, failure or cancellation. No partial result is published.

Input manifests remain bounded at 256 MiB. The new `split_utf16_source_v1` operation accepts at most 512 MiB of UTF-16LE encoding, derived from the unchanged 256 MiB UTF-8 source limit; the old `split_utf16` operation retains its previous contract. Structure manifests refer to source strings in the shared pool instead of repeating expanded numeric arrays. The pool's encoding bound is derived from at most 200,000 blocks/ranges and 256 MiB source strings; it does not increase the public document/archive/block limit. Archive entries remain bounded by the existing 256 MiB expanded total and 10,000-entry limits; assembly remains at 2 GiB. These native paths are opt-in; transport encoding overhead is not a new document acceptance limit and no public resource limit is raised to claim performance.

The host requires `epub_artifacts_v1`, `bind_structure_artifacts_v1` and `split_utf16_source_v1` in the worker's ready capability list before preparing those operations. An older binary fails with `processing_capability_unavailable`; it never silently falls back to another parser. Parsing algorithms, engine identity and already-published data identities remain unchanged.

Cancellation is `{"operation":"cancel","request_id":"uuid"}`. The active operation checks a cancellation flag and acknowledges with terminal `error` code `request_cancelled`; output already received is discarded. If it does not terminate within 2 seconds the host kills the worker. Manifest, archive and text/structure requests time out after 120 seconds; assembly has a two-hour cap. The same task-scoped abort signal covers input preparation, native execution and artifact consumption. Hashing, reads, writes and decoding cooperate with it and yield between bounded batches. Explicit service close cancels those host phases, permanently closes that executor and rejects queued successors; an internal process crash remains restartable. EOF, malformed protocol and oversized frames terminate the subprocess. A crash rejects the active request, clears unpublished output, and the next leased call starts a fresh worker. Host-owned temporary manifests are removed in `finally`; failed assembly removes only its exclusively created output. Recovery may remove abandoned attempt outputs, never published originals.

## Operations and compatibility

| Operation | Input | Logical results |
| --- | --- | --- |
| `split_utf16_source_v1` | Original UTF-16LE code units, source-derived encoding bound | `{start,end}` spans in batches of 128; Node slices its original JS string |
| `epub_artifacts_v1` | `{path,sha256,capture_structure}` | Completed artifact manifest; ordered tagged range/block rows reference a shared UTF-16LE pool |
| `bind_structure_artifacts_v1` | Standardized range/block metadata with verified UTF-16LE references | Completed artifact manifest; ordered range/block indexes and relative spans, reconstructed and validated against existing source IDs |
| `assemble` | Ordered chunk paths, sizes, SHA-256 values; destination, total size/hash | Verified size/hash and first ≤512 bytes for existing format-header validation |
| `pdf_page` | `{xml}` containing one bounded Poppler bbox page | Page dimensions followed by word records in batches of 128, preserving line/block order and UTF-16 text |
| `pdf_blocks` | One page's ordered words, UTF-16 text, coordinates and line/block numbers | Source text and rectangle lists in batches of 128; Node attaches the existing page/revision locator and heading |

The EPUB kernel reads selected ZIP entries without extraction, validates checksum and expanded limits, preserves legacy Latin-1/UTF-8 ZIP name decoding, XML line-ending normalization, entity decoding, CFI order, JS whitespace and UTF-16 boundaries. The TS adapter rebuilds object properties in legacy order because `JSON.stringify(blocks)` is an identity input. Markdown's AST remains remark; Chinese tokenization remains `Intl.Segmenter` with its existing normalization.

The PDF converter retains the 8 MiB XML and final page-object limit and 100,000-word limit. It refuses entity declarations and internal DTDs, never resolves external resources, and uses quick-xml for parsing. XML-only entity behavior, CRLF normalization, clipping, empty scanned pages, repeated text, JS trim and scalar-based token pieces with UTF-16 length checks match the pinned TypeScript implementation. Coordinates cross the internal wire as round-trippable decimal strings so JSON floating-point serialization cannot alter frame digests. The adapter restores finite numeric coordinates and exact property order; IDs and index fingerprints remain generated by the existing TypeScript functions. Results are per-page, never a whole-book JSON payload.

Node validates output field types, span bounds, source identities, ordering, exact quotes and known source block IDs. It generates existing IDs and fingerprints. Existing lease/access checks and the transaction publish only completed results; partial, cancelled or stale attempts cannot become valid search indexes. Original, published result, cache and attempt scratch lifecycles remain distinct.

## Validation

Use a clean shell with Node 24, the [pinned Rust toolchain](../rust-toolchain.toml) and no inherited processor settings. The test harness reads `FERAE_PROCESSING_WORKER`. Run these commands at the repository root.

```sh
npm ci
npm run check:rust
npm run test:rust
cargo build --release --locked --workspace
FERAE_RUST_TESTS=1 FERAE_PROCESSING_WORKER="$PWD/target/release/ferae-processing-worker" \
  node --import ./scripts/env-test.mjs --import tsx --test tests/processing/processing-worker.test.ts
```

Native tests cover exact legacy fingerprints, Chinese, emoji, lone-surrogate boundaries, CRLF, entities, large fragmented ranges, source mismatch, chunk corruption, path containment, retained destination files, durable engine plans, cancellation, crash and restart. See the [Ferae performance record](architecture/performance.md) for paired tests and the [native build guide](rust-processing-delivery.md) for packaging and startup checks.

The original `epub`, `bind_structure` and `split_utf16` operations remain available for protocol compatibility and controlled differential tests. Production adapters select the capability-versioned artifact operations; no pre-existing limit is silently applied to their expanded wire representation.
