#!/usr/bin/env bash
# Run in a clean repository root after npm ci. No existing DB or Docker required.
# --handoff also tests cross-session handoffs and the public browser event example.
set -euo pipefail
if [[ $# -gt 1 || (${1:-} != "" && ${1:-} != --handoff && ${1:-} != --limited) ]]; then
  echo 'Usage: bash scripts/verify-backend-local.sh [--handoff | --limited]' >&2
  exit 2
fi
if [[ $EUID == 0 || ! -f tests/jobs/work-runs.test.mjs || ! -d node_modules/tsx ]]; then
  echo 'Use a non-root account and run npm ci in the checkout first.' >&2
  exit 2
fi
if [[ ${1:-} == --handoff ]]; then
  for file in tests/reading/handoff.test.mjs tests/domain/handoff.test.ts dist-server/index.js; do
    if [[ ! -f "$file" ]]; then
      echo "Missing $file. Use a built integration checkout for --handoff." >&2
      exit 2
    fi
  done
  source scripts/locked-chromium.sh
fi
# Do not inherit a production URL, *_FILE override, application key or PG service.
exec env -i PATH="$PATH" HOME="$HOME" LD_LIBRARY_PATH="${LD_LIBRARY_PATH:-}" \
  PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="${PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH:-}" \
  bash -s -- "$@" <<'LOCAL_TESTS'
set -euo pipefail
umask 077
export LANG=C.UTF-8
if ! command -v initdb >/dev/null && command -v pg_config >/dev/null; then
  export PATH="$(pg_config --bindir):$PATH"
fi
for tool in initdb pg_ctl createdb pg_dump pg_restore node; do
  command -v "$tool" >/dev/null || { echo "Missing $tool" >&2; exit 2; }
done
git rev-parse HEAD
tmp=$(mktemp -d /tmp/ferae-backend.XXXXXXXX)
cleanup() {
  if [[ -f "$tmp/pg/postmaster.pid" ]]; then
    pg_ctl -D "$tmp/pg" -m fast -w stop >/dev/null || return 1
  fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
export PGUSER=backend_test PGHOST=127.0.0.1
PGPORT=$(node -e "const s=require('node:net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")
export PGPORT
node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))" > "$tmp/password"
initdb -D "$tmp/pg" -U "$PGUSER" -A scram-sha-256 --pwfile="$tmp/password" --encoding=UTF8 >/dev/null
pg_opts="-h 127.0.0.1 -p $PGPORT -k $tmp"
launch=()
if [[ ${1:-} == --limited ]]; then
  cpu=$(awk '/^Cpus_allowed_list:/{split($2,cpu,/[-,]/);print cpu[1]}' /proc/self/status)
  [[ $cpu =~ ^[0-9]+$ ]]
  launch=(taskset -c "$cpu" prlimit --core=0:0 --data=201326592:201326592)
  pg_opts+=" -c shared_buffers=32MB -c work_mem=1MB -c max_connections=12 -c maintenance_work_mem=16MB"
fi
"${launch[@]}" pg_ctl -D "$tmp/pg" -o "$pg_opts" -l "$tmp/postgres.log" -w start
export PGPASSWORD="$(<"$tmp/password")"
url="postgresql://$PGUSER:$PGPASSWORD@$PGHOST:$PGPORT"
createdb backend_test
tests=(tests/jobs/work-runs.test.mjs)
if [[ ${1:-} == --handoff ]]; then
  tests+=(tests/database/migration-*.test.* tests/reading/handoff.test.mjs tests/domain/handoff.test.ts
    tests/workflow/workflows.test.ts tests/research/research-task.test.ts tests/reading/reading-history.test.ts
    tests/workflow/visual-workflow-sdk.test.mjs tests/research/threads*.test.ts)
fi
(
  export NODE_ENV=test FERAE_INTEGRATION_TESTS=1 FERAE_PG_RESTORE_TESTS=1
  export DATA_DIR="$tmp/data" DATABASE_URL="$url/backend_test"
  if command -v ngspice >/dev/null; then export FERAE_NGSPICE_TESTS=1; fi
  if [[ -f execution/worker.py ]]; then export FERAE_EXECUTION_WORKER="$PWD/execution/worker.py"; fi
  if [[ ${1:-} == --limited ]]; then
    node scripts/benchmark-limited.mjs suite
    for load in projects recovery; do
      createdb "${load}_test"
      DATABASE_URL="$url/${load}_test" node scripts/benchmark-limited.mjs "$load"
    done
  else
    node --import tsx --test --test-concurrency=1 "${tests[@]}"
  fi
)
if [[ ${1:-} != --handoff ]]; then exit 0; fi
# The handoff API suite disables csv-charts after creating real data. The
# browser example below also forces a dropped SSE connection and account loss.
mkdir -p work
if command -v jq >/dev/null; then
  export FERAE_TEST_HANDOFF_CLI=1
else
  echo 'Optional chart CLI check skipped (jq unavailable)' >&2
fi
NODE_ENV=test FERAE_INTEGRATION_TESTS=1 DATABASE_URL="$url/backend_test" node scripts/verify-backend-events.mjs
LOCAL_TESTS
