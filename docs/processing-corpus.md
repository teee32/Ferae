# Fixed real-input compatibility corpus

The versioned [manifest](processing-corpus.json) records source, rights, byte count and SHA-256. Original files, copied baseline code and comparison outputs live in ignored `work/processing-corpus/`; no book bytes are committed.

| Input | Provenance and use | Coverage |
|---|---|---|
| Alice's Adventures in Wonderland, Lewis Carroll | Project Gutenberg ebook 11, downloaded unmodified from the Gutenberg/PGLAF mirror. Its OPF states “Public domain in the USA”; the embedded Gutenberg license is retained. | Full EPUB body, chapters, CFI, UTF-16 ranges, original block IDs and structural bindings |
| W3C WAI dummy PDF | Public W3C fixture under the [W3C Document License](https://www.w3.org/copyright/document-license-2023/). Local copies include source/attribution notices. | Actual Poppler XML, page dimensions, word rectangles and source blocks |
| Historical README from PR #5 | Repository-local input from PR #5 baseline `94661605f048356df7adb9c55a5c00b7e3f92135`. The baseline has no separate LICENSE file; no third-party redistribution license is asserted. | Real Chinese Markdown, remark ranges, splitting, line/UTF-16 locators and source bindings |

For a new Ferae check use Node 24, the [pinned Rust toolchain](../rust-toolchain.toml), Poppler and a Git checkout containing the historical parser. The checked README is the original fixture from the commit above. Substituting today's README changes the test. Run from a clean shell without inherited processor overrides. Skip `--fetch` for an offline run with all pinned files already present.

```sh
npm ci
git cat-file -e 94661605f048356df7adb9c55a5c00b7e3f92135:server/research/text.ts
node scripts/processing-corpus.mjs --fetch
node scripts/processing-corpus.mjs --check
cargo build --release --locked -p vibe-processing-worker
node --import ./scripts/env-test.mjs --import tsx scripts/check-processing-corpus.ts
```

The compatibility command also requires `pdftotext` from Poppler. It extracts the old parser modules from the pinned git commit, runs the new Rust worker with protocol/version/source identity pinned, and compares exact JSON, block IDs and SHA-256 fingerprints. JSON property ordering is checked because existing fingerprints depend on serialization. The Markdown AST continues to use remark, and both PDF paths consume the same Poppler output. No database, model service or model credential is used.

`work/processing-corpus/results/report.json` records the application commit, exact adapter/dependency source digests, worker binary digest, Node/Poppler versions and input/output fingerprints. The source digests identify changes tested before their milestone commit. Adjacent ignored JSON outputs make any mismatch inspectable. A mismatch exits unsuccessfully; outputs are never accepted by updating an expected hash automatically.

The historical run in [processing-corpus-results.json](processing-corpus-results.json) passed exact comparisons for all three inputs: Alice produced 99 blocks and 830 structural nodes, the PDF produced one page with three words, and the README produced three blocks and 32 structural nodes. The first real-book run exposed nested `block_spans` JSON key ordering drift; reconstructing those fields in legacy order fixed the mismatch, and the complete run passed afterward.

Gutenberg regenerates EPUB files, including internal filenames. The manifest pins the acquired bytes and generation date; a later upstream regeneration intentionally fails checksum verification. Retain this ignored corpus alongside benchmark artifacts, or restore those same bytes from an approved local artifact. Replacing the corpus requires a reviewed manifest change and a fresh compatibility run. A download failure does not silently substitute another edition.

The [Ferae performance comparison](architecture/performance.md) uses a wider workload. This small compatibility corpus contains one complete book, one small PDF fixture and one repository document. It does not establish large-PDF performance, mixed reading/search P95, broad book-format coverage or Windows/macOS runtime acceptance. The synthetic scale and performance reports remain separate.
