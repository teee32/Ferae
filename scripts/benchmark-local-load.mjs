#!/usr/bin/env node
// Run from a compiled target checkout. Keep the client and observer outside the measured service.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';
import { postmaster, sample } from './benchmark-processing-matrix.resources.mjs';
import { client, sha } from './work-client.mjs';
import { scenario } from './benchmark-local-load.scenario.mjs';
import { assemblySizes } from './benchmark-processing-assembly.corpus.mjs';

requireDisposableDatabase();
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
const url = new URL(process.env.DATABASE_URL);
assert.ok(['postgres:', 'postgresql:'].includes(url.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && !url.search);
const { values } = parseArgs({ options: {
  cpus: { type: 'string' }, slots: { type: 'string', default: '1' }, heap: { type: 'string', default: '256' },
  pool: { type: 'string', default: '12' }, output: { type: 'string' }, source: { type: 'boolean' },
  diagnose: { type: 'boolean' }, samples: { type: 'boolean' }, smoke: { type: 'boolean' }, tools: { type: 'boolean' }, scale: { type: 'string', default: '1' },
  chart: { type: 'string' }, csv: { type: 'string' }, size: { type: 'string', default: '2' }, tail: { type: 'boolean' }, sustain: { type: 'boolean' },
} });
assert.ok(values.output, 'Specify an unused --output file');
assert.match(values.cpus, /^\d+(,\d+)*$/);
assert.match(values.slots, /^(1|2|4|8|auto)$/);
assert.match(values.pool, /^(2|4|12)$/);
assert.match(values.heap, /^(192|256)$/);
assert.match(values.scale, /^[1-9]\d?$/);
assert.ok(!values.source || values.smoke, 'Measurements require a clean release');
if (values.samples) assert.ok(values.diagnose, 'Use --samples only with --diagnose');
if (values.diagnose) assert.ok(!values.csv && !values.tools && !values.chart && values.scale === '1',
  'Profile mixed reading separately from tool and CSV measurements');
if (values.sustain) assert.ok(!values.csv && !values.tools && !values.smoke && !values.chart && !values.tail && values.scale === '1',
  'Use --sustain for a full mixed reading run without a separate CSV, tool or chart profile');
if (values.tail) assert.ok(values.csv && !values.smoke && !values.tools && values.scale === '1',
  'Use --tail only for the single-scale CSV profile');
if (values.chart) {
  assert.match(values.chart, /^(0|8)$/);
  assert.ok(!values.csv && !values.tools);
}
if (values.csv) {
  assert.ok(!values.tools && !values.source, 'Use a separate release pair for the CSV probe');
  assert.match(values.csv, /^(configured|auto|rust)$/);
  assert.match(values.size, /^[0-4]$/);
}
const worker = values.csv ? resolve(process.env.FERAE_PROCESSING_WORKER ?? 'target/release/ferae-processing-worker') : undefined;
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const revision = git('rev-parse', 'HEAD');
const release = values.source ? null : JSON.parse(await readFile(resolve('dist-server/release.json'), 'utf8'));
if (release) {
  assert.equal(git('status', '--porcelain'), '');
  for (const build of release.web ? [release, release.web] : [release]) {
    assert.equal(build.git_sha, revision);
    assert.equal(build.dirty, false);
  }
  assert.match(release.build_id, /^[a-f0-9]{64}$/);
}
const driver = Object.fromEntries(await Promise.all(['', '.app', '.scenario', ...(values.tools ? ['.tools'] : []), ...(values.chart ? ['.charts'] : [])].map(async name => {
  const file = 'benchmark-local-load' + name + '.mjs';
  return [file, sha(await readFile(new URL(file, import.meta.url)))];
})));
for (const file of ['benchmark-processing-matrix.resources.mjs', 'work-client.mjs']) {
  driver[file] = sha(await readFile(new URL(file, import.meta.url)));
}
if (values.diagnose) driver['profile-local-load.mjs'] = sha(await readFile(new URL('./profile-local-load.mjs', import.meta.url)));
if (values.samples) driver['profile-loop-samples.mjs'] = sha(await readFile(new URL('./profile-loop-samples.mjs', import.meta.url)));
const mask = async pid => {
  const status = await readFile('/proc/' + pid + '/status', 'utf8');
  const value = status.match(/^Cpus_allowed_list:\s*(.*)$/m)?.[1];
  assert.ok(value, 'Unable to verify CPU affinity');
  return value;
};
const { output, ...profile } = values;
const report = { revision, build_id: release?.build_id, node: process.version, driver, profile, passed: false };
if (worker) {
  report.worker_sha256 = sha(await readFile(worker));
  report.csv_bytes = assemblySizes[Number(values.size)];
  report.driver['benchmark-processing-assembly.corpus.mjs'] = sha(await readFile(new URL('./benchmark-processing-assembly.corpus.mjs', import.meta.url)));
}
await writeFile(output, JSON.stringify(report) + '\n', { mode: 0o600, flag: 'wx' });
const observer = new pg.Client({ connectionString: url.href });
await observer.connect();
const schema = 'load_' + randomUUID().replaceAll('-', '');
const scratch = await mkdtemp(join(tmpdir(), 'ferae-load-'));
const publicOrigin = 'http://127.0.0.1';
const actors = Object.fromEntries(['reader', 'writer', 'solver'].map(name => [name, { id: randomUUID(), tokens: [randomUUID(), randomUUID()] }]));
const projects = Object.fromEntries(Object.entries({ read: 'reader', large: 'writer', small: 'writer', solve: 'reader' })
  .map(([name, owner]) => [name, { id: randomUUID(), owner }]));
let service, child, finish, closed;
try {
  const { rows: [pgInfo] } = await observer.query("SELECT pg_backend_pid() AS pid,current_setting('fsync') AS fsync,current_setting('synchronous_commit') AS sync,current_setting('full_page_writes') AS pages,current_setting('server_version') AS version");
  const dbPid = postmaster(pgInfo.pid);
  assert.equal(pgInfo.fsync, 'on'); assert.equal(pgInfo.sync, 'on'); assert.equal(pgInfo.pages, 'on');
  report.postgres = pgInfo.version;
  report.observer_cpu_mask = await mask('self');
  report.postgres_cpu_mask = await mask(dbPid);
  for (const ext of ['vector', 'pg_trgm']) await observer.query('CREATE EXTENSION IF NOT EXISTS ' + ext + ' WITH SCHEMA public');
  await observer.query('CREATE SCHEMA ' + schema);
  await observer.query('SET search_path TO ' + schema + ',public');
  await observer.query('CREATE TABLE schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  const env = Object.fromEntries(['HOME', 'PATH', 'LANG', 'LD_LIBRARY_PATH', 'TMPDIR', 'TZ'].map(key => [key, process.env[key]]));
  Object.assign(env, {
    DATABASE_URL: url.href, DATA_DIR: scratch, MASTER_KEY: randomBytes(32).toString('base64'),
    PUBLIC_ORIGIN: publicOrigin, WEBAUTHN_RP_ID: '127.0.0.1', NODE_ENV: 'test', RUN_WORKER: 'false',
    FERAE_INTEGRATION_TESTS: '1', FERAE_BATCH_SLOTS: values.slots, DATABASE_POOL_SIZE: values.pool,
    RATE_LIMIT_PER_MINUTE: '600', FERAE_PROCESSING_SLOTS: '1',
  });
  if (worker) {
    env.FERAE_PROCESSING_WORKER = worker;
    env.FERAE_PROCESSING_ROOT = scratch;
    env.FERAE_PROCESSING_POLICY = values.csv === 'auto' ? 'auto' : 'configured';
    if (values.csv === 'rust') env.FERAE_FILE_PROCESSOR = 'rust';
  }
  if (values.chart) env.FERAE_LOCAL_RESULT_CACHE_MB = values.chart;
  if (values.tools) {
    const { launch } = await import('./benchmark-local-load.tools.mjs');
    service = await launch(scratch, actors, values.cpus);
    env.FERAE_EXECUTION_SOCKET = service.socket;
  }
  const script = fileURLToPath(new URL('./benchmark-local-load.app.mjs', import.meta.url));
  child = spawn('taskset', ['-c', values.cpus, process.execPath, '--max-old-space-size=' + values.heap,
    ...(values.source ? ['--import', 'tsx'] : []), script], { env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  closed = once(child, 'close');
  async function exchange(request) {
    assert.ok(child.connected);
    const controller = new AbortController();
    try {
      const message = once(child, 'message', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]) });
      child.send(request);
      const [reply] = await Promise.race([message, closed.then(([code]) => { throw new Error('Load service exited ' + code); })]);
      return reply;
    } finally { controller.abort(); }
  }
  const { origin, budget, cpus } = await exchange({ schema, actors, projects, tools: service?.ids, source: values.source, diagnose: values.diagnose, samples: values.samples });
  report.budget = budget;
  report.parallelism = cpus;
  report.affinity = await mask(child.pid);
  const expand = spec => spec.split(',').flatMap(part => {
    const [first, last = first] = part.split('-').map(Number);
    return Array.from({ length: last - first + 1 }, (_, i) => first + i);
  });
  assert.deepEqual(expand(report.affinity), expand(values.cpus));
  const sessions = name => actors[name].tokens.map(token => client(origin, token, publicOrigin));
  const start = async () => {
    const { rows: [row] } = await observer.query('SELECT pg_current_wal_insert_lsn() AS lsn');
    const sampleStart = performance.now();
    finish = sample(child.pid, dbPid, worker, service?.trees, sampleStart);
    // The service sets its zero between receiving 'start' and sending
    // 'started'. Bound the relative clock without relying on wall time.
    const beforeStart = values.diagnose ? performance.now() : null;
    assert.equal(await exchange('start'), 'started');
    const afterStart = values.diagnose ? performance.now() : null;
    return async origin => {
      report.application = await exchange('finish');
      report.resources = finish(); finish = undefined;
      child.send('collected');
      if (values.diagnose) report.application.diagnostics.origin_ms = [beforeStart - origin, afterStart - origin];
      if (service) report.sample_offset_ms = sampleStart - origin;
      if (service) report.solver_resources = service.verifySamples(report.resources);
      report.wal_bytes = Number((await observer.query('SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),$1) AS bytes', [row.lsn])).rows[0].bytes);
    };
  };
  const run = values.chart ? (await import('./benchmark-local-load.charts.mjs')).charts : scenario;
  await run({ profile, observer, projects, sessions, start, report, service });
  assert.deepEqual(await closed, [0, null]);
  if (values.diagnose) {
    const { operations, requests, dropped } = report.application.diagnostics;
    assert.equal(dropped, 0);
    const [before, after] = report.application.diagnostics.origin_ms;
    assert.ok(before <= after && after <= 0);
    if (values.samples) {
      const { cpu, stalls } = report.application.diagnostics;
      assert.ok(cpu.samples > 0 && cpu.start_ms <= 0 && cpu.end_ms >= report.application.interval_ms);
      assert.equal(cpu.windows.length, stalls.length);
    }
    assert.ok(operations.some(row => row.op === 'claim' && row.id === null));
    assert.equal(requests.length, report.summary.requests);
    const sessions = new Set(operations.filter(r => r.op === 'session').map(r => r.id));
    for (const r of requests) {
      assert.ok(sessions.has(r.id));
      assert.ok(Number.isFinite(r.ms) && r.status >= 200 && r.status < 300);
    }
  }
  assert.equal(git('rev-parse', 'HEAD'), revision);
  if (release) assert.equal(git('status', '--porcelain'), '');
  if (worker) assert.equal(sha(await readFile(worker)), report.worker_sha256);
  report.passed = true;
} finally {
  if (finish) { try { finish(); } catch { /* A prior service error takes precedence. */ } }
  if (child && child.exitCode === null && !child.signalCode) child.kill();
  if (closed) await closed;
  await service?.close();
  await observer.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
  await observer.end();
  await rm(scratch, { recursive: true, force: true });
  await writeFile(output, JSON.stringify(report) + '\n');
}
console.log(JSON.stringify({ revision, profile, ...report.summary }));
