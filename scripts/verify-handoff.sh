#!/usr/bin/env bash
# Run after npm ci in the root, server/workbench, sdk/client and sdk/extension-host.
# Both the database and the browser consumer have private, disposable instances.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/locked-chromium.sh
umask 077
state=$(mktemp -d "${TMPDIR:-/tmp}/ferae-handoff-XXXXXXXX")
export COMPOSE_PROJECT_NAME="ferae-handoff-$(node -p "require('crypto').randomUUID().slice(0,12)")"
export FERAE_TEST_STATE_DIR="$state"
export FERAE_TEST_DB_PORT="${FERAE_HANDOFF_DB_PORT:-55462}"
database() {
  env -i PATH="$PATH" HOME="$HOME" XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-}" \
    FERAE_TEST_STATE_DIR="$state" FERAE_TEST_DB_PORT="$FERAE_TEST_DB_PORT" \
    COMPOSE_PROJECT_NAME="$COMPOSE_PROJECT_NAME" node scripts/test-v2-db.mjs "$@"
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
env -i PATH="$PATH" HOME="$HOME" VIBE_INTEGRATION_TESTS=1 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="$PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH" \
  node --env-file="$state/.env" --import tsx --test --test-concurrency=1 \
    tests/v2/migration-*.test.* tests/v2/workflows.test.ts tests/v2/research-task.test.ts \
    tests/v2/handoff.test.mjs tests/v2/work-runs.test.mjs tests/v2/threads*.test.ts \
    tests/v2/reading-history.test.ts tests/v2/visual-workflow-sdk.test.mjs tests/domain/*.test.ts
# Reproduce loss of a native EventSource connection against the compiled API.
# The observer scenario creates a new schema with no users.
env -i PATH="$PATH" HOME="$HOME" VIBE_INTEGRATION_TESTS=1 VIBE_TEST_HANDOFF_CLI=1 \
  PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="$PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH" \
  node --env-file="$state/.env" scripts/verify-backend-events.mjs
npm run test:browser-examples -- --release
git rev-parse HEAD
