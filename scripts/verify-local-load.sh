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
  complex) driver=profile-import-complex.mjs ;;
  *) echo 'Usage: bash scripts/verify-local-load.sh mixed|import|complex --cpus MASK --output NEW_PATH [profile options]' >&2; exit 2 ;;
esac
shift
drivers=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# Pass only explicit input; ambient PG variables, app settings and authentication
# material must not select an existing database, workspace, or processing policy.
exec env -i PATH="$PATH" LD_LIBRARY_PATH="${LD_LIBRARY_PATH:-}" LANG=C.UTF-8 \
  VIBE_BENCH_OBSERVER_CPU="${VIBE_BENCH_OBSERVER_CPU:-}" \
  VIBE_PROCESSING_WORKER="${VIBE_PROCESSING_WORKER:-$PWD/target/release/vibe-processing-worker}" \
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
echo "Target $target"
root=$(mktemp -d /tmp/vibe-load.XXXXXXXX)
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
export NODE_ENV=test VIBE_INTEGRATION_TESTS=1 VIBE_PRIVATE_PG=1
export PUBLIC_ORIGIN=http://127.0.0.1:3000 WEBAUTHN_RP_ID=127.0.0.1
MASTER_KEY=$(node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))")
export MASTER_KEY
observe=()
if [[ -n "$VIBE_BENCH_OBSERVER_CPU" ]]; then
  [[ "$VIBE_BENCH_OBSERVER_CPU" =~ ^[0-9]+$ ]] || { echo 'Use a single available observer CPU number' >&2; exit 2; }
  observe=(taskset -c "$VIBE_BENCH_OBSERVER_CPU")
fi
"${observe[@]}" node "$@"
[[ "$(git rev-parse HEAD)" == "$target" && -z "$(git status --porcelain)" ]]
DISPOSABLE_LOAD
