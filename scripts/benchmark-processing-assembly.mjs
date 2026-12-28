#!/usr/bin/env node
// Upload boundary experiment. No parse worker runs. The real queued parse is verified.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';
import { assemblyCsv, assemblySizes, chunkBytes } from './benchmark-processing-assembly.corpus.mjs';
import { postmaster, sample } from './benchmark-processing-matrix.resources.mjs';

const { values: args } = parseArgs({ options: {
  candidate: { type: 'string', default: '.' }, worker: { type: 'string' }, report: { type: 'string' },
  'app-cpus': { type: 'string' }, arms: { type: 'string', default: 'BC' },
  rounds: { type: 'string', default: '3' }, smoke: { type: 'boolean' },
} });
assert.ok(args.report && args['app-cpus'], 'Supply --app-cpus 0,1 and a new --report path');
assert.match(args['app-cpus'], /^\d+(?:,\d+)*$/);
assert.ok(['BC', 'BCH', 'BH'].includes(args.arms) && ['3', '5'].includes(args.rounds));
assert.equal(process.platform, 'linux');
requireDisposableDatabase();
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
const database = new URL(process.env.DATABASE_URL);
assert.ok(['postgres:', 'postgresql:'].includes(database.protocol) && !database.search &&
  ['localhost', '127.0.0.1', '[::1]'].includes(database.hostname) && /^\/[a-zA-Z0-9_]+_test$/.test(database.pathname));
const tree = resolve(args.candidate), output = resolve(args.report);
const driver = dirname(fileURLToPath(import.meta.url));
const worker = await realpath(args.worker ?? join(tree, 'target/release/ferae-processing-worker'));
const arms = [...args.arms], rounds = args.smoke ? 1 : Number(args.rounds);
const sizes = args.smoke ? [chunkBytes - 1, chunkBytes + 1] : assemblySizes;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const corpus = sizes.map(bytes => ({ bytes, digest: hash(assemblyCsv(bytes)) }));
const git = (...args) => execFileSync('git', ['-C', tree, ...args], { encoding: 'utf8' }).trim();
const read = async name => (await readFile(name, 'utf8')).trim();
const mask = async pid => (await read('/proc/' + pid + '/status')).match(/^Cpus_allowed_list:\s*(.*)$/m)[1];
const cpus = mask => new Set(mask.split(',').flatMap(part => {
  const [first, last = first] = part.split('-').map(Number);
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}));

async function identity() {
  const sha = git('rev-parse', 'HEAD');
  assert.equal(git('status', '--porcelain'), '', 'Use a pinned, clean application checkout');
  const release = JSON.parse(await read(join(tree, 'dist-server/release.json')));
  for (const manifest of release.web ? [release, release.web] : [release]) {
    assert.equal(manifest.git_sha, sha);
    assert.equal(manifest.dirty, false);
  }
  assert.match(release.build_id, /^[a-f0-9]{64}$/);
  const files = {};
  for (const name of ['package-lock.json', 'Cargo.lock', 'dist-server/release.json', 'dist-server/uploads/store.js',
    'dist-server/processing/context.js', 'dist-server/processing/files.js', 'dist-server/processing/client.js']) {
    files[name] = hash(await readFile(join(tree, name)));
  }
  for (const name of ['benchmark-processing-assembly.mjs', 'benchmark-processing-assembly.corpus.mjs',
    'benchmark-processing-assembly.worker.mjs', 'benchmark-processing-matrix.resources.mjs']) {
    files[name] = hash(await readFile(join(driver, name)));
  }
  return { sha, dirty: false, build_id: release.build_id, files, worker_sha256: hash(await readFile(worker)) };
}

// Compare process identity in memory. Do not publish process identifiers.
function liveWorker(parent) {
  const found = [];
  for (const pid of readdirSync('/proc').filter(entry => /^\d+$/.test(entry))) {
    try {
      const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (Number(fields[1]) === parent && readlinkSync('/proc/' + pid + '/exe') === worker) found.push(pid + '/' + fields[19]);
    } catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error; }
  }
  return found;
}

const admin = new pg.Client({ connectionString: database.href });
let postgres, current;
async function trial(item, arm, round) {
  const schema = 'assembly_' + randomUUID().replaceAll('-', '');
  const url = new URL(database);
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  const root = await mkdtemp(join(tmpdir(), 'assembly-'));
  let created = false;
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    created = true;
    await admin.query('CREATE TABLE ' + schema + '.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
    const env = { DATABASE_URL: url.href, DATA_DIR: root, NODE_ENV: 'test', FERAE_INTEGRATION_TESTS: '1',
      FERAE_PROCESSING_ROOT: root, FERAE_PROCESSING_WORKER: worker, FERAE_PROCESSING_SLOTS: '1', FERAE_BATCH_SLOTS: '1',
      DATABASE_POOL_SIZE: '12', RUN_WORKER: 'false', MASTER_KEY: randomBytes(32).toString('base64') };
    for (const name of ['HOME', 'PATH', 'LD_LIBRARY_PATH', 'TMPDIR', 'LANG', 'LC_ALL']) if (process.env[name]) env[name] = process.env[name];
    if (arm === 'H') env.FERAE_PROCESSING_POLICY = 'auto';
    else for (const module of ['FILE', 'TEXT', 'EPUB', 'PDF_TEXT', 'STRUCTURE']) {
      env['FERAE_' + module + '_PROCESSOR'] = module === 'FILE' && arm === 'C' ? 'rust' : 'legacy';
    }
    const began = performance.now();
    const child = fork(join(driver, 'benchmark-processing-assembly.worker.mjs'), [], {
      cwd: tree, env, execPath: 'taskset', execArgv: ['-c', args['app-cpus'], process.execPath, '--max-old-space-size=192'],
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'advanced',
    });
    current = child;
    const resources = [], observed = [];
    let result, stop, failure;
    child.on('error', error => { failure = error; });
    child.on('message', msg => {
      try {
        if (msg.type === 'result') result = msg;
        else {
          if (msg.type === 'start') stop = sample(child.pid, postgres, worker);
          else {
            assert.equal(msg.type, 'stop');
            resources.push(stop());
            stop = undefined;
            observed.push(liveWorker(child.pid));
          }
          child.send('ok');
        }
      } catch (error) { failure = error; child.kill(); }
    });
    const closed = new Promise(resolve => child.once('close', (code, signal) => resolve(code ?? signal)));
    child.send({ ...item, schema, arm });
    const exit = await closed;
    current = undefined;
    if (stop) { try { stop(); } catch { /* Preserve the original failure. */ } }
    if (failure) throw failure;
    assert.equal(exit, 0, 'Assembly child failed, ' + String(exit));
    assert.deepEqual(cpus(result.affinity), cpus(args['app-cpus']));
    assert.deepEqual(result.receipts.map(row => row.phase), ['first', 'reused']);
    assert.equal(resources.length, 2);
    const rust = result.plan.processors.file === 'rust';
    assert.deepEqual(observed[0], observed[1], 'A reused trial must keep the same Rust process');
    assert.equal(observed[0].length, Number(rust));
    const samples = result.receipts.map((row, i) => {
      assert.equal(resources[i].rust.observed, Number(rust));
      return { ...row, resources: resources[i] };
    });
    return { arm, round, bytes: item.bytes, affinity: result.affinity, process_lifetime_ms: performance.now() - began,
      plan: result.plan, worker_reused: rust ? true : null, rejected_bad_digest: true, verified_rollback: true, state: result.state, samples };
  } finally {
    try { if (created) await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}

function stats(values) {
  const sorted = values.toSorted((a, b) => a - b);
  assert.equal(sorted.length, rounds);
  assert.ok(sorted.every(Number.isFinite));
  return { n: rounds, min: sorted[0], p50: sorted[Math.ceil(rounds / 2) - 1], p95: sorted[Math.ceil(rounds * .95) - 1], max: sorted.at(-1) };
}
function summarize(runs) {
  const rows = [];
  for (const bytes of sizes) for (const phase of ['first', 'reused']) {
    const metrics = {};
    for (const arm of arms) {
      const batch = runs.filter(r => r.arm === arm && r.bytes === bytes);
      const selected = batch.map(run => run.samples.find(row => row.phase === phase));
      const sample = map => stats(selected.map(map));
      metrics[arm] = {
        chunk_promotions: selected.filter(row => row.reused_chunk).length,
        assembly_ms: sample(row => row.leased_assembly_publish_ms), upload_ms: sample(row => row.through_publication_ms),
        node_cpu_ms: sample(row => row.node_cpu_ms), app_cpu_ms: sample(row => row.resources.application.cpu_ms),
        peak_rss: sample(row => row.resources.application.peak_rss), database_cpu_ms: sample(row => row.resources.database.cpu_ms),
        wal_bytes: sample(row => row.wal_bytes), file_processors: batch.map(r => r.plan.processors.file),
      };
      if (arm !== 'B') {
        const b = metrics.B.assembly_ms, t = metrics[arm].assembly_ms;
        metrics[arm].vs_B = { assembly_reduction_pct: 100 * (1 - t.p50 / b.p50), ranges_separate: t.max < b.min,
          upload_reduction_pct: 100 * (1 - metrics[arm].upload_ms.p50 / metrics.B.upload_ms.p50) };
      }
    }
    rows.push({ bytes, phase, metrics });
  }
  return rows;
}
const report = {
  kind: 'upload-assembly-boundary-v1', started: new Date().toISOString(), status: 'incomplete',
  smoke: Boolean(args.smoke), arms, rounds, corpus, sources: await identity(),
  controls: { app_cpus: args['app-cpus'], observer_cpus: await mask('self'), old_space_mib: 192, chunk_bytes: chunkBytes,
    batch_slots: 1, processor_slots: 1, node: process.version, cpu_max: await read('/sys/fs/cgroup/cpu.max'),
    memory_max: await read('/sys/fs/cgroup/memory.max') }, runs: [],
};
if (arms.includes('H')) git('grep', '-q', 'PROCESSING_POLICY', '--', 'server/processing');
await mkdir(dirname(output), { recursive: true });
await writeFile(output, JSON.stringify(report) + '\n', { flag: 'wx', mode: 0o600 });
async function save() {
  const path = output + '.' + randomUUID();
  await writeFile(path, JSON.stringify(report) + '\n', { flag: 'wx', mode: 0o600 });
  await rename(path, output);
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { process.exitCode = 1; current?.kill(); });
try {
  await admin.connect();
  const { rows: [settings] } = await admin.query("SELECT pg_backend_pid() pid, current_setting('server_version') version," +
    "current_setting('synchronous_commit') synchronous_commit,current_setting('fsync') fsync,current_setting('full_page_writes') full_page_writes");
  postgres = postmaster(settings.pid);
  delete settings.pid;
  assert.ok(settings.fsync === 'on' && settings.synchronous_commit === 'on' && settings.full_page_writes === 'on');
  report.controls.postgres = { ...settings, affinity: await mask(postgres) };
  for (let i = 0; i < rounds; i++) {
    for (let j = 0; j < sizes.length; j++) {
      const item = corpus[(i + j) % sizes.length];
      const shift = (i + sizes.indexOf(item.bytes)) % arms.length;
      const order = [...arms.slice(shift), ...arms.slice(0, shift)];
      for (const arm of order) {
        assert.ok(!process.exitCode, 'Interrupted');
        report.pending = { round: i + 1, arm, bytes: item.bytes };
        const run = await trial(item, arm, i + 1);
        report.runs.push(run);
        console.log(i + 1, arm, item.bytes, ...run.samples.map(s => s.leased_assembly_publish_ms.toFixed(2)));
      }
      await save();
    }
  }
  assert.deepEqual(await identity(), report.sources, 'Candidate, binary or benchmark changed');
  report.summary = summarize(report.runs);
  report.status = 'passed';
  report.completed = new Date().toISOString();
  delete report.pending;
} catch (error) {
  report.status = 'failed';
  report.error = { kind: error.name, code: error.code };
  throw error;
} finally {
  try { await admin.end(); }
  finally { await save(); }
}
