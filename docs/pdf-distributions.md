# Ferae PDF service configurations and historical packaging

For a current Linux deployment, follow the [deployment guide](deployment.md) and the [isolated service instructions](../deploy/pdf/README.md). The service accepts authenticated document bytes on a private network. It owns a disposable source cache. Ferae owns the original, permissions, leases and published indexes. Keep the existing storage mount, service token and Compose project when upgrading.

## Linux service selection

| Configuration | Isolated service | Application setting |
|---|---|---|
| Base [Compose file](../compose.yaml) with `--profile pdf` | Node and Poppler, `ferae-pdf:local` | Set `PDF_SERVICE_URL=http://pdf:8082` in the deployment environment. |
| [Full override](../deploy/compose.pdf-full.yaml) | Rust candidate, `ferae-pdf:rust`, started as a dependency | The override sets the internal URL. |
| [Modular override](../deploy/compose.pdf-modular.yaml) with `--profile pdf` | Rust candidate, `ferae-pdf:rust`, enabled explicitly | The override sets the internal URL. |
| [External override](../deploy/compose.pdf-external.yaml) | A separately managed, reachable service | Supply `PDF_SERVICE_URL` and a matching private `pdf_service_token` file. |

After initializing a deployment, check **one** configuration from the repository root. The following commands validate the merged configuration without starting containers or printing credentials. The external option requires the operator's URL. Use the same file list and profile for subsequent builds and starts. If you run a separate Worker, set `RUN_WORKER=false` for the app and add `--profile worker`. Both services need the same PDF URL and token.

```sh
docker compose --profile pdf config --quiet
docker compose -f compose.yaml -f deploy/compose.pdf-full.yaml config --quiet
docker compose -f compose.yaml -f deploy/compose.pdf-modular.yaml --profile pdf config --quiet
docker compose -f compose.yaml -f deploy/compose.pdf-external.yaml config --quiet
```

Keep the Node service as the default until the [comparison criteria](architecture/performance.md) are met. The service choice and the [per-job converter](processing-protocol.md) are independent. For example, `FERAE_PDF_TEXT_PROCESSOR=rust` selects the conversion of one page of Poppler output for new jobs. It leaves the HTTP service, PDF.js and existing plans unchanged.

## Archived native distribution record

The rest of this document describes the pre-split desktop builds. Its `local/` commands and installer workflows belong to the historical repository, available at `c1a9360752fca8a096d10a9dcf28b7240635b0e2`. For example, run `git show c1a9360752fca8a096d10a9dcf28b7240635b0e2:local/package.mjs` from a clone with full history. Refer to the [client handoff](architecture/client-handoff.md) for source ownership. The measurements below apply only to the builds identified there.

### Historical defaults and engine ownership

The existing `compose.yaml --profile pdf` deployment continues to use `deploy/pdf/Dockerfile.legacy`. Rust has not met the measured performance gates and does not replace this default. The explicit `deploy/compose.pdf-full.yaml` and `deploy/compose.pdf-modular.yaml` overrides opt into the Rust candidate. `deploy/compose.pdf-external.yaml` uses the operator's isolated service URL. These candidate configurations are testable, not a performance acceptance claim.

Local packages default to `modular`. Every package contains release builds of `vibe-processing-worker` and `vibe-pdf-service`. File, text and structure processors stay `legacy` unless the local instance configuration explicitly sets `fileProcessor`, `textProcessor`, `epubProcessor`, `pdfTextProcessor` or `structureProcessor` to `rust`. The values affect subsequent tasks, not an already pinned attempt.

- `full` requires verified native PDF engines, their runtime libraries, fonts, licenses and corresponding-source materials. Packaging fails if any component is absent. First startup copies the immutable engine into the managed component directory and starts its PDF service automatically.
- `modular` starts without an engine. Installing its checked Poppler component through the existing administrator tool API causes the supervisor to start the service automatically. Until then the tool state is `not_installed`; large-PDF preparation returns a component error and preserves the original.
- `external-pdf` never starts a local PDF engine. Configure `pdfServiceUrl` in the local instance JSON and put the service token in `config/external-pdf-token`, private to that account. The token is not included in ordinary API responses or a package. The URL is an HTTP(S) origin, without embedded credentials, path, query or fragment.

The local service binds `127.0.0.1`, uses an independently generated 256-bit token and persistent private port, receives no business database or model credentials, and stops before the local database. Component changes trigger a verified restart; failures use bounded backoff. An occupied saved port is an error, never permission to stop another process. Native PDF execution requires Linux bubblewrap, Windows AppContainer/Job Object, or macOS sandbox-exec. Isolation failure never falls back to unrestricted execution. A runtime engine fault is shown as failed while the business service remains available; a full-package smoke still fails its acceptance gate. Invalid or missing full assets are rejected before startup.

### Historical builds and provenance

On each target runner:

```sh
npm ci
npm run build:rust
npm run build
node local/build-runtime.mjs
node local/package.mjs --profile=modular
node local/smoke.mjs
```

Windows x64 and macOS ARM64 installers must be built and executed on their native runners. Linux packaging additionally supports a complete local tar bundle; Linux service deployment uses Compose. Windows Rust release binaries use the static MSVC CRT, matching the native helpers, so an unbundled developer redistributable is not an implicit requirement. Users do not need Cargo or a compiler after installation. `work/rust/<target>/manifest.json` records the protocol, toolchain, Cargo lock digest and both executable digests. The native `licenses/` directory retains each used locked Cargo dependency’s actual license/NOTICE files, origin/checksum/SPDX metadata, and the Rust standard-library copyright notices; the public Ferae workspace is licensed under Apache-2.0. Docker images carry the same notice inventory. Packages carry `distribution.json`; their build identity includes the selected configuration, binaries and PDF manifest. Installer filenames add the configuration while preserving the product name/version.

Native Windows PostgreSQL executables embed a process-local UTF-8 code-page manifest so Chinese installation/data paths survive their narrow Windows APIs. This requires Windows 10 1903 or newer and does not change the system locale. The native workflow exercises a Chinese/spaced database root and an actual Rust input path longer than 260 characters; success in that smoke does not establish every PostgreSQL/installer long-path or file-lock scenario.

To prepare a **real self-contained engine directory**, include `bin/pdfinfo`, `bin/pdftotext`, `bin/pdftoppm` (with `.exe` on Windows), all non-system dependencies, tested fonts/configuration, licenses, and the applicable corresponding-source materials. Resolve library symlinks to ordinary files. Then inventory its exact bytes:

```sh
node local/pdf-engine-manifest.mjs ENGINE_DIRECTORY ENGINE_VERSION HTTPS_SOURCE_URL LICENSE_PATHS SOURCE_MATERIAL_PATHS TARGET COMPONENT_VERSION
```

The optional component version distinguishes package/security-patch revisions from the upstream engine version reported by Poppler. Existing manifests without it use the upstream version. A different component digest never replaces an installed same-version directory; assign a new component version. The two path lists are comma-separated relative paths. `TARGET` is `linux-x64`, `win32-x64`, or `darwin-arm64`. The command validates every file hash, length and boundary, rejects symlinks, extra files, duplicate/case-folded paths, missing fonts and incomplete engine executables, and caps a component at 30,000 members/3 GiB. Source-material presence does not substitute for checking that those materials satisfy the actual dependency licenses.

For a reviewed Linux PDF image that includes its recorded dependency/source closure, `node local/export-linux-pdf-engine.mjs IMAGE` exports a checked candidate bundle and records its image digest. The native export requires glibc >= 2.36 and still needs native sandbox/rendering acceptance; copying bytes does not satisfy that gate.

Put this directory at `work/local-build/<target>/pdf-engine`, or set `VIBE_PDF_ENGINE_DIR`, then run `node local/stage-pdf-component.mjs` to produce a checked offline component catalog. Full and modular builds consume this same directory/catalog. `node local/package.mjs --profile=full` fails closed when the directory is missing. Installing or packaging an engine is not permission to reparse existing books.

Release automation can instead fetch an operator-maintained HTTPS component catalog using `local/fetch-pdf-engine.mjs URL SHA256 DESTINATION TARGET`. The independently supplied catalog digest authenticates the complete per-file download plan; members each carry their own size/SHA-256. Redirects, unbounded streams and archive extraction are not accepted. Use workflow inputs or repository variables `PDF_CATALOG_URL` and `PDF_CATALOG_SHA256`. No invented download URL or unchecked latest engine is used.

### Historical CI and acceptance evidence

The Rust CI matrix runs formatting, Clippy, tests and a real release worker task on Linux, Windows x64 and macOS ARM64. Installer CI executes the packaged PostgreSQL/pgvector, Web API, controls, restart recovery and UTF-16 worker smoke on each target. Full smoke additionally checks authenticated PDF upload, real Poppler text/JPEG output, and service shutdown. Native compilation alone is not recorded as installation or operating-system acceptance.

When full assets are unavailable, installer CI writes `Full-PDF-assets-blocked` and a BLOCKED summary, skips the full configuration, and still builds the requested modular/external configurations. A green remaining matrix does not mean full acceptance. Installation through the OS installer UI, upgrades, Windows long/file-locked paths, macOS trust prompts and platform sandbox operation require their own target-system records.

As of implementation, upstream Conda-forge publishes Poppler 22.12.0 binary packages for all three target architectures, with SHA-256 metadata at `https://api.anaconda.org/package/conda-forge/poppler`. Those individual packages are **not** accepted self-contained engines: their dependency closures, relocations, font configuration and license/source materials still require verified assembly, and their patch sets differ from Debian's security package. The Windows-only upstream release at `https://github.com/oschwartz10612/poppler-windows` also does not establish macOS/Linux equivalence. Neither is silently adopted as a complete multi-platform catalog.

Native installer CI 44113136229, against candidate `5e9a0519338ea3916a44b7729dc4c9937683ead7`, built the modular and external-PDF packages on Linux x64, Windows x64 and macOS ARM64 and passed their real bundled-runtime smoke tests. Windows includes static-CRT Rust binaries and AppContainer binary-pipe checks; macOS checks the actual signed app resources. This evidence predates the final license inventory and integration follow-up, which require their own builds. Full assets were explicitly blocked in this run.

Local verification on 2026-11-17: Linux Rust release build, real worker smoke, sixteen local configuration/distribution tests and all three Compose combinations passed. The checked Linux engine export rendered text and JPEG in an offline container; its actual administrator component installation and repeated-install idempotency passed. This host rejects bubblewrap's UID-map setup with `Read-only file system`, so native Linux local-PDF sandbox acceptance remains blocked. Native Windows/macOS full engines, OS installer UI, upgrade and trust-prompt acceptance remain unverified. These limits must remain visible in the delivery ledger.
