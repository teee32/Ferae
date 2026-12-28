#!/usr/bin/env node
// Linux, local disposable PostgreSQL, compiled releases. No external services.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { cpus, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { requireDisposableDatabase } from '../tests/v2/disposable-database.mjs';
import { postmaster, sample } from './benchmark-processing-matrix.resources.mjs';
import { workload } from './measure-ferae.workload.mjs';
import { verifyRelease } from './release.mjs';
import { client, sha } from './work-client.mjs';

const { values } = parseArgs({ options: {
  candidate: { type: 'string', default: '.' }, historical: { type: 'string' }, report: { type: 'string' },
  'app-cpus': { type: 'string' }, smoke: { type: 'boolean' }, recovery: { type: 'boolean' },
  'sustain-seconds': { type: 'string', default: '0' }, 'read-rounds': { type: 'string' },
} });
assert.equal(process.platform, 'linux');
assert.ok(values.report, 'Use --report with a new JSON path');
const candidate = resolve(values.candidate), path = resolve(values.report);
const driver = dirname(fileURLToPath(import.meta.url));
const mask = values['app-cpus'];
if (mask) assert.match(mask, /^\d+(,\d+)*$/);
const sustain = Number(values['sustain-seconds']);
assert.ok(Number.isSafeInteger(sustain) && sustain >= 0 && sustain <= 1800);
// Four simultaneous GETs per round. Bound the long burst under the same
// 6000/minute test server limit, including its normal imports and probes.
const readRounds = values['read-rounds'] === undefined ? undefined : Number(values['read-rounds']);
if (readRounds !== undefined) assert.ok(!values.smoke && Number.isSafeInteger(readRounds) &&
  readRounds >= 24 && readRounds <= 1024, 'Use --read-rounds 24..1024 only for full runs');
requireDisposableDatabase();
assert.equal(process.env.VIBE_INTEGRATION_TESTS, '1');
assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
const url = new URL(process.env.DATABASE_URL);
assert.ok(['postgres:', 'postgresql:'].includes(url.protocol) && !url.search && !url.hash &&
  ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && /^\/[a-zA-Z0-9_]+_test$/.test(url.pathname),
'Require a dedicated local *_test PostgreSQL URL without overrides');

async function digest(root, paths) {
  const entries = [];
  for (const file of paths.toSorted()) entries.push([file, sha(await readFile(join(root, file)))]);
  return sha(JSON.stringify(entries));
}
async function identity() {
  const harness_sha256 = await digest(driver, ['measure-ferae.mjs', 'measure-ferae.workload.mjs', 'release.mjs',
    'work-client.mjs', 'benchmark-processing-matrix.resources.mjs']);
  if (!values.historical) {
    const release = await verifyRelease(candidate);
    assert.match(release.git_sha, /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i);
    assert.ok(release.dirty === false || release.dirty === null);
    return { harness_sha256, release };
  }
  // The pre-split build:server command emits no API-only manifest. Check
  // Git object IDs for its original inputs and identify emitted files separately.
  assert.ok(!values.recovery, 'Recovery switches processor plans on Ferae with a packaged worker');
  const ref = values.historical;
  assert.match(ref, /^[0-9a-f]{40}$/);
  const names = ['server', 'package.json', 'package-lock.json', 'tsconfig.server.json', 'scripts/copy-server-assets.mjs'];
  const files = execFileSync('git', ['-C', dirname(driver), 'ls-tree', '-rz', ref, '--', ...names], { encoding: 'utf8' });
  const sources = new Set();
  for (const record of files.split('\0').filter(Boolean)) {
    const [entry, name] = record.split('\t');
    const data = await readFile(join(candidate, name));
    const hash = createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex');
    assert.equal(entry.split(' ')[2], hash, name);
    sources.add(name);
  }
  const tree = async base => (await readdir(join(candidate, base), { recursive: true, withFileTypes: true }))
    .filter(item => item.isFile()).map(item => join(item.parentPath, item.name).slice(candidate.length + 1));
  assert.deepEqual(new Set(await tree('server')), new Set([...sources].filter(f => f.startsWith('server/'))));
  const compiled = await tree('dist-server');
  assert.ok(compiled.includes('dist-server/index.js') && !compiled.includes('dist-server/release.json'),
    'Use a fresh historical API-only archive built with npm run build:server');
  return { harness_sha256, historical: { git_sha: ref, compiled_sha256: await digest(candidate, compiled) } };
}

const schema = 'ferae_measure_' + randomUUID().replaceAll('-', '');
const db = new pg.Client({ connectionString: url.href, statement_timeout: 30_000 });
const token = randomBytes(32).toString('base64url'), key = randomBytes(32).toString('base64');
const proc = async name => (await readFile(name, 'utf8')).trim();
const affinity = async pid => (await proc('/proc/' + pid + '/status')).match(/^Cpus_allowed_list:\s*(.*)$/m)[1];
const controls = { node: process.version, cpu: cpus()[0].model, cpu_max: await proc('/sys/fs/cgroup/cpu.max'),
  memory_max: await proc('/sys/fs/cgroup/memory.max'), harness_cpus: await affinity('self'), old_space_mib: 256,
  pool: 12, batch_slots: 1, processing_slots: 1, http_concurrency: 4, upload_lanes: 2, sustain_seconds: sustain,
  recovery: !!values.recovery, smoke: !!values.smoke, ...(readRounds && { read_rounds: readRounds }) };
const report = { kind: 'ferae-service-v1', started: new Date().toISOString(), controls, sources: await identity(), windows: {} };
let current, pgRoot, data;
async function stop(crash = false) {
  if (!current) return;
  const { child, closed } = current;
  const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
  try {
    assert.ok(child.kill(crash ? 'SIGKILL' : 'SIGTERM'), 'Service exited early');
    assert.equal(await closed, crash ? 'SIGKILL' : 0);
  } finally { clearTimeout(timer); current = undefined; }
}
async function start(workers, changePlan = false) {
  assert.ok(!current && !process.exitCode);
  const socket = createServer();
  await new Promise((ok, fail) => socket.once('error', fail).listen(0, '127.0.0.1', ok));
  const port = String(socket.address().port);
  await new Promise(ok => socket.close(ok));
  const origin = 'http://127.0.0.1:' + port;
  const env = { PATH: process.env.PATH, LANG: 'C.UTF-8', TZ: 'UTC', TMPDIR: data, NODE_ENV: 'production',
    PUBLIC_ORIGIN: origin, HOST: '127.0.0.1', PORT: port, DATABASE_URL: url.href, DATA_DIR: data, MASTER_KEY: key,
    INDEX_ENRICHMENT_ENABLED: 'true', DATABASE_POOL_SIZE: '12', RATE_LIMIT_PER_MINUTE: '6000',
    RUN_WORKER: String(workers), VIBE_BATCH_SLOTS: '1', VIBE_PROCESSING_SLOTS: '1', VIBE_PROCESSING_ROOT: data,
    ...(changePlan ? { FERAE_TEXT_PROCESSOR: 'rust' } : {}) };
  const args = ['--max-old-space-size=256', 'dist-server/index.js'];
  const begin = performance.now();
  const child = spawn(mask ? 'taskset' : process.execPath, mask ? ['-c', mask, process.execPath, ...args] : args,
    { cwd: candidate, env, stdio: 'ignore' });
  current = { child, closed: new Promise(done => {
    child.once('error', error => done(error.code));
    child.once('close', (code, signal) => done(code ?? signal));
  }) };
  for (;;) {
    assert.ok(child.pid && child.exitCode === null && !child.signalCode, 'Service failed to start');
    assert.ok(performance.now() - begin < 60_000, 'Startup timeout');
    const response = await fetch(origin + '/health', { signal: AbortSignal.timeout(2500) })
      .catch(error => { if (error.cause?.code !== 'ECONNREFUSED') throw error; });
    if (response) {
      assert.equal(response.status, 200);
      assert.equal((await response.json()).status, 'ok');
      break;
    }
    await delay(20);
  }
  const ready_ms = performance.now() - begin;
  const actual = await affinity(child.pid);
  if (controls.service_cpus) assert.equal(actual, controls.service_cpus);
  if (mask) {
    const allowed = actual.split(',').flatMap(part => {
      const [first, last = first] = part.split('-').map(Number);
      return Array.from({ length: last - first + 1 }, (_, i) => first + i);
    });
    assert.deepEqual(new Set(allowed), new Set(mask.split(',').map(Number)));
  }
  controls.service_cpus = actual;
  return { api: client(origin, token), ready_ms };
}
async function observe(label, work) {
  const finish = sample(current.child.pid, pgRoot, join(candidate, 'dist-server/native/vibe-processing-worker'));
  let value;
  try { value = await work(); }
  finally {
    const { points, ...totals } = finish();
    const rss = points.filter((p, i) => !i || Math.floor(p.elapsed_ms / 60_000) > Math.floor(points[i - 1].elapsed_ms / 60_000));
    report.windows[label] = { ...totals, initial_rss: points[0].application.rss, end_rss: points.at(-1).application.rss,
      minute_samples: rss.map(p => ({ elapsed_ms: p.elapsed_ms, application_rss: p.application.rss })) };
  }
  return value;
}

await mkdir(dirname(path), { recursive: true });
await writeFile(path, JSON.stringify({ status: 'incomplete', ...report }) + '\n', { flag: 'wx', mode: 0o600 });
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { process.exitCode = 1; current?.child.kill(); });
const cleanup = new AsyncDisposableStack();
const failures = [];
try {
  data = await mkdtemp(join(tmpdir(), 'ferae-measure-'));
  cleanup.defer(() => rm(data, { recursive: true, force: true }));
  await db.connect();
  cleanup.defer(() => db.end());
  const { rows: [settings] } = await db.query("SELECT current_setting('server_version') AS version, pg_backend_pid() pid," +
    "current_setting('fsync') fsync,current_setting('full_page_writes') full_page_writes," +
    "current_setting('synchronous_commit') synchronous_commit, current_setting('shared_buffers') shared_buffers," +
    "(SELECT count(*)::int FROM pg_tables WHERE schemaname='public') public_tables");
  assert.equal(settings.public_tables, 0, 'Use an empty dedicated test database');
  assert.ok(settings.fsync === 'on' && settings.full_page_writes === 'on' && settings.synchronous_commit === 'on');
  pgRoot = postmaster(settings.pid);
  delete settings.pid;
  controls.postgres = { ...settings, cpus: await affinity(pgRoot) };
  await db.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await db.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await db.query('CREATE SCHEMA ' + schema);
  cleanup.defer(() => db.query('DROP SCHEMA ' + schema + ' CASCADE'));
  await db.query('SET search_path=' + schema + ',public');
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  cleanup.defer(() => stop());
  await workload({ start, stop, observe, db, token, report });
  await stop();
  assert.deepEqual(await identity(), report.sources, 'Build or driver changed');
  report.status = 'passed';
} catch (error) {
  report.status = 'failed';
  report.error = { kind: error.name, code: error.code };
  failures.push(error);
}
try {
  await cleanup.disposeAsync();
} catch (error) {
  report.status = 'cleanup_failed';
  report.cleanup_error = { kind: error.name, code: error.code };
  failures.push(error);
}
report.completed = new Date().toISOString();
try { await writeFile(path, JSON.stringify(report, null, 2) + '\n'); }
catch (error) { failures.push(error); }
if (failures.length === 1) throw failures[0];
if (failures.length > 1) throw new AggregateError(failures, 'Measurement and cleanup diagnostics');
