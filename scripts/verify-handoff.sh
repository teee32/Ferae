#!/usr/bin/env bash
# Run after npm ci in the root, server/workbench, sdk/client and sdk/extension-host.
# Both the database and the browser consumer have private, disposable instances.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/locked-chromium.sh
umask 077
state=$(mktemp -d "${TMPDIR:-/tmp}/ferae-handoff-XXXXXXXX")
export FERAE_TEST_PROJECT="ferae-test-handoff-$(node -p "require('crypto').randomUUID().slice(0,12)")"
export FERAE_TEST_STATE_DIR="$state"
export FERAE_TEST_DB_PORT="${FERAE_HANDOFF_DB_PORT:-55462}"
database() {
  env -i PATH="$PATH" HOME="$HOME" XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-}" \
    FERAE_TEST_STATE_DIR="$state" FERAE_TEST_DB_PORT="$FERAE_TEST_DB_PORT" \
    FERAE_TEST_PROJECT="$FERAE_TEST_PROJECT" node scripts/test-database.mjs "$@"
}
cleanup() {
  if [[ -f "$state/.env" ]]; then database --down; fi
  rm -rf -- "$state"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

git rev-parse HEAD
npm run api:verify
npm run build
npm run release:verify
npm run client:build
npm run test:client-guides
database
env -i PATH="$PATH" HOME="$HOME" FERAE_INTEGRATION_TESTS=1 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="$PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH" \
  node --env-file="$state/.env" --import tsx --test --test-concurrency=1 \
    tests/database/migration-*.test.* tests/workflow/workflows.test.ts tests/research/research-task.test.ts \
    tests/reading/handoff.test.mjs tests/jobs/work-runs.test.mjs tests/research/threads*.test.ts \
    tests/reading/reading-history.test.ts tests/workflow/visual-workflow-sdk.test.mjs tests/domain/*.test.ts
# Reproduce loss of a native EventSource connection against the compiled API.
# The observer scenario creates a new schema with no users.
env -i PATH="$PATH" HOME="$HOME" FERAE_INTEGRATION_TESTS=1 FERAE_TEST_HANDOFF_CLI=1 \
  PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="$PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH" \
  node --env-file="$state/.env" scripts/verify-backend-events.mjs
npm run test:browser-examples -- --release
git rev-parse HEAD
