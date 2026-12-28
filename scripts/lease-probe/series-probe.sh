#!/usr/bin/env bash
# Single-host diagnostic. Use an isolated temporary host and a clean, built checkout.
set -euo pipefail
umask 077
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
if [[ ${1:-} != --isolated ]]; then
  exec taskset -c 2 env -i PATH="$PATH" HOME="$HOME" LD_LIBRARY_PATH="${LD_LIBRARY_PATH:-}" LC_ALL=C.UTF-8 \
    bash "$here/series-probe.sh" --isolated "$@"
fi
shift
mode=${1:-}
[[ $mode == --fair || $mode == --compiled ]]
shift
n=1
if [[ ${1:-} =~ ^[1-6]$ ]]; then n=$1; shift; fi
r=; sha=; parent=/tmp
while [[ $# -gt 0 ]]; do
  case $1 in
    --root) r=$(realpath "$2") ;;
    --sha) sha=$2 ;;
    --out-parent) parent=$(realpath "$2") ;;
    *) exit 2 ;;
  esac
  shift 2
done
if [[ -z $r && -z $sha ]]; then
  r=$(pwd -P)
  sha=ad87f52a279ec65c1bdbe54226f95f0a2b784318
fi
[[ -d $r && $sha =~ ^[0-9a-f]{40}$ && -d $parent && $parent != *[[:space:]]* ]]
owner=$(id -un)
[[ $(id -u) != 0 && $owner =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]]
export GIT_OPTIONAL_LOCKS=0
check_release() (
  cd "$r"
  [[ $(git -c core.fsmonitor=false rev-parse HEAD) == "$sha" ]]
  git -c core.fsmonitor=false diff --quiet HEAD
  [[ -z $(git -c core.fsmonitor=false ls-files --others --exclude-standard -- server src) ]]
  [[ -d node_modules/pg && -d node_modules/tsx && -s dist-server/app.js ]]
  [[ $(node -p 'const m=require("./dist-server/release.json"); m.dirty === false ? m.git_sha : ""') == "$sha" ]]
)
check_release
case "$mode" in
  --fair)
    panel=fair; port=55749; cpu=0,1; affinity=0-1; heap=512; pool=5; max=24; buf=96; io=on
    opts=(-c track_io_timing=on)
    export RATE_LIMIT_PER_MINUTE=6000
    cmd=(taskset -c 0,1 node --import tsx work/benchmark-project-fairness.mjs --fair)
    ;;
  --compiled)
    panel=compiled; port=55750; cpu=0; affinity=0; heap=256; pool=2; max=12; buf=32; io=off
    opts=(-c work_mem=1MB -c maintenance_work_mem=16MB)
    cmd=(taskset -c 3 node work/benchmark-limited.mjs profile --compiled --heap-256)
    ;;
  *) exit 2 ;;
esac
run=$(mktemp -d "$parent/$panel.XXXXXXXX")
echo "LEASE_RUN=$run"
cd "$run"
export PGUSER="$owner" PGHOST=127.0.0.1 PGPORT=$port PGDATA=$run/pg PGDATABASE=postgres
export NODE_ENV=test VIBE_INTEGRATION_TESTS=1 VIBE_PROCESSING_SLOTS=1 NODE_OPTIONS=--max-old-space-size=$heap DATABASE_POOL_SIZE=$pool
export PUBLIC_ORIGIN=http://127.0.0.1:4398 WEBAUTHN_RP_ID=127.0.0.1 TMPDIR=$run/tmp DATA_DIR=$run/data
MASTER_KEY=$(openssl rand -base64 32)
export MASTER_KEY
mkdir "$TMPDIR" "$DATA_DIR"
for item in server src tests node_modules package.json dist-server; do ln -s "$r/$item" .; done
for cfg in "$r"/tsconfig*.json; do ln -s "$cfg" .; done
python3 -B "$here/prepare.py" "$r/scripts" "$run/work" > scripts.sha256
(cd work && sha256sum -c --status ../scripts.sha256)
echo "$panel $sha $n $(node --version)" > manifest
python3 -B - "$port" <<'PY'
import socket,sys
for port in [4398,int(sys.argv[1])]:
    with socket.socket() as s:
        s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
        s.bind(('127.0.0.1',port))
PY
taskset -c "$cpu" initdb -D "$PGDATA" --locale=C.UTF-8 -A trust > init.log
start=(taskset -c "$cpu")
if [[ $panel == compiled ]]; then start+=(prlimit --core=0:0 --data=201326592:201326592); fi
"${start[@]}" pg_ctl -D "$PGDATA" \
  -o "-k $run -p $port -c listen_addresses=127.0.0.1 -c shared_buffers=${buf}MB -c max_connections=$max ${opts[*]}" \
  -l "$run/pg.log" -w start
stop_pg() { pg_ctl -D "$PGDATA" -m fast -w stop; }
trap stop_pg EXIT
[[ $(psql -XAt -v ON_ERROR_STOP=1 -c 'show data_directory') == "$PGDATA" ]]
[[ $(psql -XAt -v ON_ERROR_STOP=1 -c "select current_setting('server_version_num')::int/10000,current_setting('max_connections'),current_setting('shared_buffers'),current_setting('track_io_timing')") == "17|$max|${buf}MB|$io" ]]
pid=$(head -1 "$PGDATA/postmaster.pid")
[[ $(awk '/^Cpus_allowed_list:/{print $2}' "/proc/$pid/status") == "$affinity" ]]
for ((i=1; i<=n; i++)); do
  db="leaseprobe${i}_test"
  createdb "$db"
  echo "START $panel $i"
  DATABASE_URL="postgresql://$PGUSER@127.0.0.1:$port/$db" "${cmd[@]}" > "$i.raw" 2> "$i.err"
  sha256sum "$i.raw" >> raw.sha256
  echo "END $panel $i"
done
stop_pg
trap - EXIT
check_release
(cd work && sha256sum -c --status ../scripts.sha256)
touch complete
echo "LEASE_OK=$run"
