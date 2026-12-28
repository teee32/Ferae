#!/usr/bin/env bash
# One profile per disposable Linux PostgreSQL instance. The target is the
# current clean checkout. The driver may belong to a separate clean checkout.
set -euo pipefail
if [[ $EUID == 0 || ! -f scripts/benchmark-import-scale.ts || ! -d node_modules/tsx ]]; then
  echo 'Use a non-root Linux account and run npm ci in the target checkout.' >&2
  exit 2
fi
case "${1:-}" in
  mixed) driver=benchmark-local-load.mjs ;;
  import) driver=measure-import.mjs ;;
  scale) driver=benchmark-import-scale.ts ;;
  complex) driver=profile-import-complex.mjs ;;
  matrix) driver=benchmark-processing-matrix.mjs ;;
  assembly) driver=benchmark-processing-assembly.mjs ;;
  fences|recovery|project-churn) driver="benchmark-processing-matrix.$1.mjs" ;;
  arrivals) driver=benchmark-mixed.mjs ;;
  service) driver=measure-ferae.mjs ;;
  agent) driver=measure-agent-platform.mjs ;;
  observers) driver=benchmark-observers.mjs ;;
  job-read) driver=benchmark-job-read.mjs ;;
  queue) driver=benchmark-scheduling.mjs ;;
  idle) driver=measure-ferae-idle.mjs ;;
  *) echo 'Usage: bash scripts/verify-local-load.sh mixed|import|scale|complex|matrix|assembly|fences|recovery|project-churn|arrivals|service|agent|observers|job-read|queue|idle [driver options]' >&2; exit 2 ;;
esac
shift
drivers=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# Pass only explicit input; ambient PG variables, app settings and authentication
# material must not select an existing database, workspace, or processing policy.
exec env -i PATH="$PATH" LD_LIBRARY_PATH="${LD_LIBRARY_PATH:-}" LANG=C.UTF-8 \
  FERAE_BENCH_CLIENT_CPU="${FERAE_BENCH_CLIENT_CPU:-}" \
  FERAE_AGENT_SAMPLES="${FERAE_AGENT_SAMPLES:-20}" \
  FERAE_BENCH_OBSERVER_CPU="${FERAE_BENCH_OBSERVER_CPU:-}" \
  FERAE_PROCESSING_WORKER="${FERAE_PROCESSING_WORKER:-$PWD/target/release/ferae-processing-worker}" \
  bash -s -- "$drivers/$driver" "$@" <<'DISPOSABLE_LOAD'
set -euo pipefail
umask 077
if ! command -v initdb >/dev/null && command -v pg_config >/dev/null; then
  export PATH="$(pg_config --bindir):$PATH"
fi
for tool in initdb pg_ctl createdb psql node git taskset; do
  command -v "$tool" >/dev/null || { echo "Missing $tool" >&2; exit 2; }
done
[[ -f "$1" && -r /proc/self/io ]]
target=$(git rev-parse HEAD)
[[ -z "$(git status --porcelain)" ]] || { echo 'Use a clean target checkout.' >&2; exit 2; }
echo "Target $target" >&2
root=$(mktemp -d /tmp/ferae-load.XXXXXXXX)
cleanup() {
  if [[ -f "$root/pg/postmaster.pid" ]]; then
    pg_ctl -D "$root/pg" -m fast -w stop >/dev/null || return 1
  fi
  rm -rf -- "$root"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
export HOME="$root" TMPDIR="$root" DATA_DIR="$root/data"
mkdir "$DATA_DIR"
export PGUSER=load_test PGHOST=127.0.0.1 PGDATABASE=load_test
PGPORT=$(node -e "const s=require('node:net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")
export PGPORT
node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))" > "$root/password"
initdb -D "$root/pg" -U "$PGUSER" -A scram-sha-256 --pwfile="$root/password" --encoding=UTF8 >/dev/null
pg_options="-h 127.0.0.1 -p $PGPORT -k $root"
# Only the explicitly requested statement profile pays for instrumentation.
statements=0
if [[ $1 == */measure-import.mjs ]]; then
  previous=
  for argument in "$@"; do
    if [[ $argument == --diagnostic=statements || ( $previous == --diagnostic && $argument == statements ) ]]; then
      statements=1
      pg_options+=" -c shared_preload_libraries=pg_stat_statements -c pg_stat_statements.track_planning=on"
      break
    fi
    previous=$argument
  done
fi
pg_ctl -D "$root/pg" -o "$pg_options" -l "$root/pg.log" -w start >/dev/null
PGPASSWORD=$(<"$root/password") createdb "$PGDATABASE"
PGPASSWORD=$(<"$root/password") psql -Xq -v ON_ERROR_STOP=1 \
  -c 'CREATE EXTENSION vector WITH SCHEMA public; CREATE EXTENSION pg_trgm WITH SCHEMA public;'
if [[ $statements == 1 ]]; then
  PGPASSWORD=$(<"$root/password") psql -Xq -v ON_ERROR_STOP=1 -c 'CREATE EXTENSION pg_stat_statements WITH SCHEMA public'
fi
export DATABASE_URL="postgresql://$PGUSER:$(<"$root/password")@$PGHOST:$PGPORT/$PGDATABASE"
export NODE_ENV=test FERAE_INTEGRATION_TESTS=1 FERAE_PRIVATE_PG=1
if [[ $1 == */benchmark-mixed.mjs ]]; then
  read -r FERAE_BENCH_POSTGRES_PID < "$root/pg/postmaster.pid"
  export FERAE_BENCH_POSTGRES_PID
fi
export PUBLIC_ORIGIN=http://127.0.0.1:3000 WEBAUTHN_RP_ID=127.0.0.1
MASTER_KEY=$(node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))")
export MASTER_KEY
observe=()
if [[ -n "$FERAE_BENCH_OBSERVER_CPU" ]]; then
  [[ "$FERAE_BENCH_OBSERVER_CPU" =~ ^[0-9]+$ ]] || { echo 'Use a single available observer CPU number' >&2; exit 2; }
  observe=(taskset -c "$FERAE_BENCH_OBSERVER_CPU")
fi
case "$1" in
  */benchmark-scheduling.mjs)
    export RUN_WORKER=true FERAE_BATCH_SLOTS=4 DATABASE_POOL_SIZE=12
    "${observe[@]}" node --import tsx "$@" ;;
  */benchmark-observers.mjs)
    export RUN_WORKER=false DATABASE_POOL_SIZE=12 RATE_LIMIT_PER_MINUTE=6000
    "${observe[@]}" node --max-old-space-size=256 --import tsx "$@" ;;
  */measure-agent-platform.mjs) "${observe[@]}" node --import tsx "$@" ;;
  */measure-ferae-idle.mjs) "${observe[@]}" node --max-old-space-size=256 "$@" ;;
  */benchmark-import-scale.ts) "${observe[@]}" node --import ./scripts/env-test.mjs --import tsx "$@" ;;
  */benchmark-processing-matrix.*.mjs) "${observe[@]}" node --import tsx --test "$@" ;;
  *) "${observe[@]}" node "$@" ;;
esac
[[ "$(git rev-parse HEAD)" == "$target" && -z "$(git status --porcelain)" ]]
DISPOSABLE_LOAD
