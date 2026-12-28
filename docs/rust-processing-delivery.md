# Rust processing delivery and evidence ledger, November 2026

**Historical evidence.** For Ferae today, start with the [processor comparison](architecture/performance.md), [worker protocol](processing-protocol.md), [PDF service](../deploy/pdf/README.md) and [client handoff](architecture/client-handoff.md). Use `npm run build` and `npm run release:verify` on a clean checkout with Node 24 and the pinned Rust toolchain. `npm run api:verify` checks the current SDK declarations and API descriptions.

The following record concerns the former 0.3.0 package. It used main `ae5718f429071f52777d139e5b19080f4346ab61` and frontend PR #5 `94661605f048356df7adb9c55a5c00b7e3f92135` as baselines. The final runtime was `5149d132e130004c81747ff0e5299f76ffa10d85`. The original review links and historical image names below identify those artifacts. The old branches are unnecessary for retrieval.

The November 18 draft left acceptance gates open. At that time CI and installer workflows had been disabled. No merge, tag, production migration or production deployment took place as part of that verification.

## Delivery boundaries

The Node/Fastify service retains authentication, authorization, PostgreSQL transactions, durable queue leases and model calls. Rust executes bounded processing work; it does not receive database or model credentials. Ordinary PDF.js rendering/extraction, Poppler algorithms, remark AST, PostgreSQL/pgvector retrieval and existing Chinese tokenization semantics remain. Processor implementation and algorithm version are distinct identities.

The historical work covered account recent reading, foreground reading activity, durable multi-file import queues, native processing and PDF packaging. The desktop host and independent-library synchronization were proposed contracts only.

| Milestone | Current delivery and acceptance |
|---|---|
| M0 | Baselines, pinned permitted corpus, exact compatibility results and three interface contracts delivered. |
| M1 | Recent-reading/activity APIs and explicit position conflicts passed actual PostgreSQL and two-browser tests. |
| M2 | Rust library/stdio worker, bounded protocol, cancellation/crash recovery and builds delivered. Earlier-head native Linux/Windows/macOS runs passed; final-head Windows/macOS execution remains unaccepted. |
| M3 | File assembly/hash, EPUB/text/structure and PDF XML adapters passed compatibility and upgrade tests, including compact transport capacity, deep structures and exact legacy identities. Performance defaults remain legacy; final transport performance still needs remeasurement. |
| M4 | Rust HTTP PDF service, component management, Linux engine closure and three configurations delivered. Real Linux container tests passed; native full-package/platform gates remain open. |
| M5 | Persistent manifests, two-slot Web queue, retry/reselection and bounded atomic index publication passed functional tests. Scale evidence is recorded separately below. |
| M6 | Local regressions and exploratory performance reports delivered. Target-OS full engines, installation/upgrade, resource isolation and default-enablement gates are not fully accepted. |

An implemented configuration, successful compilation, skipped job or earlier-head result is not final target-system acceptance. Results below distinguish passed, skipped, not run and blocked.

## Review stack

Each pull request remains Draft. Review in dependency order; PR #5 remains independent of the Rust work and still has its original three commits above main.

| PR | Review boundary |
|---|---|
| #6 | Baseline and implementation/future contracts |
| #7 | Recent reading, activity and explicit position conflict resolution |
| #8 | Persistent Web import batches and queue |
| #9 | Rust processing library, worker and adapters |
| #10 | Bounded PostgreSQL staging and atomic publication |
| #11 | Compatible isolated Rust PDF service |
| #12 | Native distribution profiles and build tooling |
| #13 | Integrated source/version/lease fixes, compatibility, packaging follow-ups and evidence |
| #15 | Compact shared-text transport, source-capacity/depth compatibility, complete task shutdown and final Linux verification |

The integration fixes live in PR #13 and the final transport corrections in PR #15; earlier stack heads alone do not contain them. Migration files 015–019 are additive. The public OpenAPI and generated frontend types include the new reading/import interfaces; no future desktop or synchronization route is registered.

## Performance method

Compare the pinned reference, equivalent optimized TypeScript, and Rust with identical algorithms and corpus. Record commit/build identities, Rust release mode, Node/PostgreSQL/Poppler versions, available CPUs/memory, file hashes and cache state. Count the whole process tree, not only the Rust process. Use 20 warm and 5 cold small-operation samples; repeat full batches three times. Report median/P95, CPU, peak memory, disk I/O and errors. Synthetic 1,000-document/100,000-block tests describe infrastructure capacity, not book extraction quality. The 2-GiB PDF tool tests an existing limit, not a new supported maximum.

Default enablement requires at least 20% improvement in a named primary processing metric beyond measured noise, no more than 10% reading/search P95 regression under equal load, and all compatibility checks. Report optimized-TS improvements separately from language improvements. Keep legacy defaults when native gains have not been demonstrated. PDF wrapper, queue/cache and Poppler times must be separated.

## Rollout and recovery

Use per-operation configuration; no mid-attempt implementation switch and no production double publication. New tasks pin input and processor versions. The main service validates manifests and rechecks authorization/lease before publication. Temporaries are owned by a specific attempt; caches are expendable, originals and published revisions are not. A failed candidate keeps the previous complete index readable.

Migrations are additive, not a whole-library rebuild. Back up database, originals, derived files and required key material before a deployed upgrade. Turning off a Rust module only affects subsequent tasks. Application rollback that cannot read the new schema requires a validated backup restore, after separately preserving data created after upgrade; never apply destructive down migrations as an automatic fallback.

## Verification record

Tests use disposable PostgreSQL databases and generated/permitted fixtures. Local platform is Linux x64 with pinned Rust 1.91.1. The final comprehensive suite passed independently on Node **24.22.1** and the actual delivered Node **22.23.5**, against the frozen runtime `5149d132` and packaged worker `2f781044…`. [Final test provenance](processing-final-test-results.json) records versions, binary/log digests, flags, counts and unchanged runtime state. Earlier checks retain their actual source versions below.

| Check | Observed result |
|---|---|
| Final full V2 suite with real PostgreSQL, Rust worker and native PDF flags | **322/322 passed on Node 24.22.1 and independently 322/322 on delivered Node 22.23.5**, zero skips/failures; includes migration 019, original checksums, engine pins, ACL, upload/retry, exact fingerprints and transport capacity/lifecycle regressions. |
| Earlier PDF lease/publication regression group | **28/28 passed** at `50cf4254`, including expiry while waiting on an unchanged job row and on the revision publication lock. These cases also pass in the final comprehensive runs. |
| Independent compact transport/protocol regression group | **54/54 passed**, including shared large headings, nested quotes, 150 MiB ASCII/300 MiB UTF-16 transport, one 100,000-span structure node, legacy depth semantics, abort/deadline/close during every phase and corrupted/mutated artifact rejection. |
| Rust workspace unit tests / fmt / Clippy | **15/15 passed**; format and warnings-as-errors checks passed. |
| Legacy unit suite (`npm test`) | **18/18 passed**. |
| Earlier default V2 invocation without integration flags | At `48d9403`: **151 passed, 26 explicitly skipped**, zero failures; this invocation alone is not database/native acceptance. |
| Chromium complete suite with optional visual tour enabled | **22/22 passed** at runtime `48d9403`, zero skips/failures; real backend, passkeys, reader engines, EPUB selection dismissal/reflow, dual-browser position conflicts, batch reload, vault and workspace. |
| TypeScript / ESLint / Web and server builds | Passed. Final root typecheck, full ESLint and server/Rust rebuild passed; frontend source is unchanged from the successful Web build/Chromium run. |
| API drift | Final `npm run api:generate` produced no OpenAPI/type diff; generated frontend types compile. |
| Fixed permitted corpus | At final `5149d132` / packaged `2f781044…`, exact JSON/property order, text, IDs, hashes, UTF-16 locations and structure match the pinned baseline for Alice EPUB (99 blocks/830 ranges), W3C PDF and repository Markdown. See [corpus report](processing-corpus.md). |
| Earlier native installer matrix | Run 44113136229: all six modular/external Linux x64, Windows x64 and macOS ARM64 build/package/runtime smokes passed at `5e9a051`. Full profiles explicitly blocked; this does not validate subsequent changes. |

The native checks exercise actual binaries, not mocked worker replies. Protocol fault tests additionally use controlled fake workers to verify malformed output, timeouts and exit races. Functional model tests use a local deterministic fixture and do not spend provider credits.

The commands below are for the archived runtime `5149d132e130004c81747ff0e5299f76ffa10d85` only. They require that checkout's dependencies and its Web tree. In Ferae the declaration lives at [sdk/client/src/generated-api.d.ts](../sdk/client/src/generated-api.d.ts), and the browser scenarios are tracked in the [client test inventory](architecture/client-handoff.md#历史页面测试逐项交接).

```sh
npm run typecheck
npm run lint
npm test
npm run test:v2
npm run build
npm run api:generate
git diff --exit-code -- docs/openapi.json src/v2/generated-api.d.ts
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
node scripts/build-rust.mjs
node scripts/test-v2-db.mjs
VIBE_INTEGRATION_TESTS=1 VIBE_RUST_TESTS=1 VIBE_RUST_PDF_TESTS=1 \
  VIBE_PROCESSING_WORKER="$PWD/target/release/vibe-processing-worker" \
  VIBE_RUST_PDF_BINARY="$PWD/target/release/vibe-pdf-service" \
  node --env-file=work/v2-tests/.env --import tsx --test --test-concurrency=1 tests/v2/*.test.ts tests/v2/*.test.mjs
VIBE_VISUAL_TOUR=1 npm run test:e2e
```

Do not point these commands at an existing production database. The benchmark and integration harnesses additionally require explicitly named disposable databases/schemas.

## Additional measurements at the fixed candidate

The [three-arm processing/PDF report](processing-performance.md), [mixed API experiment](processing-mixed-performance.md) and [durable import scale report](processing-import-scale.md) preserve their own source/binary identities. Later fixes must not inherit these measurements without explanation.

The final compact transport was added after these measurements to remove encoding-only rejection of valid files. It uses task-owned UTF-16 pools, shared verified chapter slices and bounded JSONL rows, retaining 1 MiB protocol frames and existing business limits. The final binary **has not repeated the full performance/scale matrix**. Its functional compatibility and real-database suites passed; performance enablement remains explicitly unaccepted.

- Mixed API load at `50cf4254`, workspace worker `99d913…`: 24 runs, 1,140 measured authenticated HTTP requests and 54 warmups, zero unexpected failures and equal processing outputs. Optimized TS and Rust both yield every 16 records. Pooled warm latency improved, but cold/repeat-level position/recent-reading P95 exceeded the 10% regression guardrail. Rust throughput was 13.1% lower and application peak RSS only 3.9% lower; **default enablement is not accepted**.
- Three actual service-pipeline imports at the same candidate each saved 1,000 synthetic Markdown originals, published 100,000 source/lexical blocks and completed 3,000 free durable jobs. Durations were **318.83 / 309.82 / 306.19 seconds**, median 309.82 seconds. All original hashes, source IDs and index fingerprints were checked, including bad-chunk retransmission, cancelled-upload retry and an interrupted worker attempt. Two active uploads and one batch execution slot were respected; no model jobs were created. Each owned schema, file tree and process was cleaned afterward.
- Scale application-plus-Rust RSS median was 575.93 MiB, excluding PostgreSQL. This is a single-configuration functional scale result, not a three-arm speed comparison. It calls production upload storage functions after the actual manifest API; browser/network/timer pacing and physical disk-pressure acceptance remain unrun.

## Native PDF and distribution limits

Final Linux candidates are in `work/packages/`, with adjacent `.sha256` files. [Final distribution evidence](processing-final-distribution-results.json) records full archive digests, byte sizes, source/build identities, notice inventories and exact smoke scope. They are build artifacts, not published releases. Earlier `50cf4254` archives are preserved in their revision subdirectory with [separate evidence](processing-distribution-results.json).

| Linux configuration | Archive size | SHA-256 prefix | Final runtime `5149d132` result |
|---|---:|---|---|
| `full` | 491,624,548 bytes | `6a448ed3c841d0f6` | Build passed; bundled PostgreSQL/API and worker passed; required native PDF isolation gate failed on this host. |
| `modular` | 168,140,868 bytes | `13f98b9cf0a2a8e5` | Bundle smoke passed, including Chinese/spaced database path, long worker path, controls, persistent restart and database recovery. Engine not installed in this smoke. |
| `external-pdf` | 168,140,811 bytes | `9848a7d10807eb13` | Business/runtime smoke passed; a separate same-host test also connected the actual package to an isolated external PDF service. Physical remote-host/OS acceptance remains unrun. |

Final archive release records show a **clean `5149d132` build** and hash the actual bundled assets. Subsequent documentation/CI-only changes do not alter the compiled runtime. Earlier `50cf4254` candidates retain their truthful `dirty:true` marker from concurrently authored, excluded benchmark scripts; that older provenance is preserved, not rewritten.

The final Linux application image `vibe-reading:processing-5149d132`, image SHA-256 `78a414db…`, also built successfully. Its [offline image verification](processing-final-docker-results.json) passed with no network, a read-only root, non-root execution, dropped capabilities and no-new-privileges. It verified release/native-binary and notice inventories, native Canvas output, and a real UTF-16/Chinese/emoji worker request followed by clean exit. The separately compiled container binaries retain their own digests (`cad67fe5…` worker / `eed9db01…` PDF); the native-tar suite and PDF-container results are not relabeled as tests of these binaries. This smoke is not deployment, database-upgrade or cgroup-enforcement acceptance. The image is local and was not published to a registry.

The [final external-service result](processing-final-external-service-results.json) covers actual business-API PDF metadata/text/JPEG, source/build identity, anonymous/unrelated-admin isolation, private cache headers, restart persistence, separate service ownership and an unreachable service that leaves the business API running. A transparent TCP relay connects the host to the internal-only container network; it does not emulate the PDF protocol. The earlier internal-only published-port probe failed on this rootless host and is recorded separately. All owned resources were cleaned.

The real pinned Poppler 22.12.0 Rust container processed a 2 GiB/256-page boundary fixture, including first/last-page XML and JPEG, cache reuse, graceful/forced restart and cleanup that preserves foreign files. UID 1000, network isolation, read-only root, dropped capabilities and private cache permissions were verified. The legacy image's optional build identity was also checked against health/source/page responses. Cgroup CPU/memory/PID enforcement **could not be verified** on this rootless Docker host; configuration flags alone are not a pass.

The Linux native full bundle can start its bundled PostgreSQL/API in a Chinese/spaced directory, but PDF sandbox startup fails because this host rejects bubblewrap UID-map setup (`Read-only file system`). This is an **unaccepted full-package gate**, with no unrestricted fallback. The checked engine rendered successfully in the isolated container; that is separate evidence.

Final Linux workspace binaries are worker SHA-256 `2f78104425db3ae5f4ebc5fe404147b665d25fbdd2ebbace92a03feb41817587` and PDF-service SHA-256 `742eafb965e436d2ca94d4f4828fd574e1c0303ce0c09d400198d5404f458d20`. Build manifests retain toolchain/lock hashes and checked Rust notices. Earlier measurements intentionally retain their actual worker-only `535b32…` or workspace `99d913…` identity, as explained in the [performance report](processing-performance.md); neither is relabeled as this final compact-transport binary.

Final Windows/macOS builds, the new Windows UTF-8 process manifest/long-path smoke, full native PDF engines, OS installer UI/trust prompts, file-lock scenarios and installed upgrade/rollback remain **unaccepted**. Both workflows were manually disabled before the final dispatch, which returned HTTP 422; they remain disabled as directed. Earlier green native jobs are retained as earlier-head evidence, not relabeled as current results.

New Rust and Poppler dependency inventories retain actual notices, origins, checksums and corresponding-source materials. This is not a complete audit of every pre-existing npm native dependency: the bundled canvas package's transitive native notice closure still needs separate review before claiming comprehensive distribution-license acceptance.
