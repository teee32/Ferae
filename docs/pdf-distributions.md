# Ferae PDF service configurations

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
