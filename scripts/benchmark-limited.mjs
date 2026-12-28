// Linux-only test harness for a local, disposable PostgreSQL cluster.
// Verify the *connected* server and its workers, not Docker's requested limits.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readdirSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';

requireDisposableDatabase();
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
assert.equal(process.platform, 'linux');
assert.equal(new URL(process.env.DATABASE_URL).hostname, '127.0.0.1');
const mode = process.argv[2];
// In profile mode copy this entry point and benchmark-project-fairness.mjs
// together into each release's work/ directory. Leave tracked files intact.
const profiling = mode === 'profile';
const compiled = profiling && process.argv.includes('--compiled');
const oldSpace = profiling && process.argv.includes('--heap-256') ? 256 : 192;
const commands = new Map([
  ['profile', [fileURLToPath(new URL('./benchmark-project-fairness.mjs', import.meta.url)),
    '--diagnose', ...(compiled ? ['--compiled'] : []),
    ...process.argv.slice(3).filter((arg) => ['--upload-profile', '--poll'].includes(arg))]],
  ['suite', ['--test', '--test-concurrency=1', 'tests/jobs/work-runs.test.mjs']],
  ['projects', ['scripts/benchmark-project-fairness.mjs']],
  ['recovery', ['scripts/benchmark-run-recovery.mjs']],
]);
assert.ok(commands.has(mode), 'Choose suite, projects, profile or recovery');

const mib = 1024 ** 2;
const dataLimit = 4096 * mib; // V8 reserves large writable ranges even with a small heap.
const pgLimit = 192 * mib;
const proc = (pid, file) => readFileSync('/proc/' + pid + '/' + file, 'utf8');
const readStatus = pid => proc(pid, 'status');
const field = (text, key) => text.match(new RegExp('^' + key + ':\\s*(\\S+)', 'm'))?.[1];

async function connectedDatabase() {
  const session = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await session.connect();
  try {
    const { rows: [settings] } = await session.query(
      "SELECT pg_backend_pid() AS id, current_setting('max_connections')::int AS connections, pg_size_bytes(current_setting('shared_buffers'))::int AS buffers",
    );
    assert.equal(settings.connections, 12);
    assert.equal(settings.buffers, 32 * mib);
    const pid = Number(field(readStatus(settings.id), 'PPid'));
    assert.equal(proc(pid, 'comm').trim(), 'postgres');
    return pid;
  } finally {
    await session.end();
  }
}

const pgPid = await connectedDatabase();
const cpu = field(readStatus(pgPid), 'Cpus_allowed_list');
assert.match(cpu, /^\d+$/, 'Start PostgreSQL with a single CPU affinity');
function verify(row, limit) {
  assert.equal(field(row.status, 'Cpus_allowed_list'), cpu);
  const [, soft, hard] = proc(row.pid, 'limits').match(/^Max data size\s+(\d+)\s+(\d+)/m) ?? [];
  assert.equal(Number(soft), limit);
  assert.equal(Number(hard), limit);
}
verify({ pid: pgPid, status: readStatus(pgPid) }, pgLimit);

function sample() {
  const children = new Map();
  const rows = new Map();
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const pid = Number(name);
      const status = readStatus(pid);
      const parent = Number(field(status, 'PPid'));
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(pid);
      rows.set(pid, { pid, status });
    } catch (error) {
      if (!['ESRCH', 'ENOENT', 'EACCES'].includes(error.code)) throw error;
    }
  }
  return (pid, limit, check) => {
    const tree = new Set([pid]);
    let rss = 0, data = 0;
    for (const id of tree) {
      const row = rows.get(id);
      if (!row) continue;
      for (const child of children.get(id) ?? []) tree.add(child);
      rss += Number(field(row.status, 'VmRSS') ?? 0) * 1024;
      const bytes = Number(field(row.status, 'VmData') ?? 0) * 1024;
      data = Math.max(data, bytes);
      if (check && bytes) {
        try { verify(row, limit); }
        catch (error) { if (!['ESRCH', 'ENOENT'].includes(error.code)) throw error; }
      }
    }
    return { rss, data };
  };
}

const app = spawn('taskset', [
  '-c', cpu, 'prlimit', '--core=0:0', '--data=' + dataLimit + ':' + dataLimit,
  process.execPath, ...(compiled ? [] : ['--import', 'tsx']), ...commands.get(mode),
], {
  stdio: 'inherit', detached: true,
  env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=' + oldSpace, DATABASE_POOL_SIZE: '2', FERAE_PROCESSING_SLOTS: '1' },
});
let failure;
app.on('error', (error) => { failure = error; });
const stop = () => {
  if (app.pid && app.exitCode === null && !app.signalCode) {
    try { process.kill(-app.pid, 'SIGTERM'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
const peak = {
  application: 0, database: 0, sum_peak: 0, samples: 0, verified_samples: 0,
  ...(profiling ? { old_space_mib: oldSpace } : {}),
  affinity: Number(cpu), node_data_limit_mib: dataLimit / mib, postgres_data_limit_mib: pgLimit / mib,
  observed_app_data: 0, observed_pg_data: 0,
};
try {
  while (!failure && app.exitCode === null && !app.signalCode) {
    await delay(50);
    const measure = sample();
    const check = ++peak.samples % 10 === 0;
    const a = measure(app.pid, dataLimit, check);
    const b = measure(pgPid, pgLimit, check);
    if (check && a.data && b.data) peak.verified_samples++;
    peak.observed_app_data = Math.max(peak.observed_app_data, a.data);
    peak.observed_pg_data = Math.max(peak.observed_pg_data, b.data);
    peak.application = Math.max(peak.application, a.rss);
    peak.database = Math.max(peak.database, b.rss);
    peak.sum_peak = Math.max(peak.sum_peak, a.rss + b.rss);
    assert.ok(peak.sum_peak <= 1024 * mib, 'Sampled RSS exceeded 1 GiB');
  }
  if (failure) throw failure;
  assert.equal(app.exitCode, 0, 'Benchmark child did not finish successfully');
  assert.ok(peak.verified_samples > 0);
  console.log((mode === 'suite' ? 'RSS ' : '') + JSON.stringify(peak));
} finally {
  stop();
}
