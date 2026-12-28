#!/usr/bin/env node
// Linux + local PostgreSQL. One parent, one application child at a time, one batch slot.
import assert from 'node:assert/strict';
import { execFileSync, fork, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { cpus, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';
import { corpus, entries, localEntries, sha } from './benchmark-processing-matrix.corpus.mjs';
import { corpusRoot } from './processing-corpus.mjs';
import { postmaster, sample } from './benchmark-processing-matrix.resources.mjs';
import { verifyRelease } from './release.mjs';

const { values: args } = parseArgs({ options: {
  baseline: { type: 'string' }, candidate: { type: 'string', default: '.' },
  worker: { type: 'string' }, corpus: { type: 'string' }, local: { type: 'boolean' },
  report: { type: 'string', default: 'work/benchmarks/processing-matrix/report.json' },
  arms: { type: 'string' }, paired: { type: 'string' }, 'heap-mib': { type: 'string', default: '256' },
  'app-cpus': { type: 'string' }, smoke: { type: 'boolean' }, pilot: { type: 'boolean' }, compiled: { type: 'boolean' },
} });
assert.ok(!args.local || args.corpus === undefined, 'Use --local or --corpus, never both');
const paired = args.paired !== undefined;
if (paired) {
  assert.match(args.paired, /^[2468]$/, '--paired requires an even number of rounds between 2 and 8');
  assert.ok(!args.baseline && !args.arms && args.compiled && (args.smoke || args.pilot),
    'Use --paired N --compiled --smoke or --pilot on a single --candidate Ferae release');
} else assert.ok(args.baseline, 'Supply --baseline /path/to/the/pinned-default-checkout');
assert.ok(!(args.smoke && args.pilot));
assert.equal(process.platform, 'linux');
const appCpus = args['app-cpus'];
if (appCpus !== undefined) assert.match(appCpus, /^\d+(?:,\d+)*$/, 'Use a comma-separated CPU list, e.g. 0,1');
assert.ok(['192', '256'].includes(args['heap-mib']));
requireDisposableDatabase();
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
const database = new URL(process.env.DATABASE_URL);
assert.ok(['postgres:', 'postgresql:'].includes(database.protocol) && !database.search &&
  ['localhost', '127.0.0.1', '[::1]'].includes(database.hostname) && /^\/[a-zA-Z0-9_]+_test$/.test(database.pathname),
  'Require a dedicated local *_test PostgreSQL URL without connection overrides');

const plans = {
  A: [], B: [], C: ['file'], D: ['text'], E: ['structure'], F: ['file', 'text'],
  G: ['file', 'text', 'structure'], H: [], I: ['epub', 'pdf_text'],
};
const profile = args.smoke ? 'smoke' : args.pilot ? 'pilot' : 'full';
if (paired) plans.J = ['file', 'text', 'structure', 'epub', 'pdf_text'];
const arms = paired ? ['B', 'J'] : [...(args.arms ?? 'ABCDEFGHI')];
assert.ok(paired || (arms[0] === 'A' && (args.smoke || arms.length >= 2) && arms.every(arm => plans[arm]) && new Set(arms).size === arms.length),
  '--arms must start with the A reference and contain unique letters A through I');
const baseline = resolve(args.baseline ?? args.candidate), candidate = arms.length === 1 ? baseline : resolve(args.candidate);
const worker = resolve(args.worker ?? (paired ? join(candidate, 'dist-server/native/ferae-processing-worker') :
  process.env.FERAE_PROCESSING_WORKER ?? join(candidate, 'target/release/ferae-processing-worker')));
const driver = dirname(fileURLToPath(import.meta.url));
const path = resolve(args.report);
const strings = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim();
const git = (root, ...args) => strings('git', ['-C', root, ...args]);
const files = [
  'package-lock.json', 'Cargo.lock', 'server/processing/config.ts', 'server/processing/context.ts',
  'server/processing/client.ts', 'server/processing/artifacts.ts', 'server/processing/files.ts',
  'server/processing/text.ts', 'server/processing/structure.ts', 'server/processing/epub.ts', 'server/processing/pdf.ts',
  'server/uploads/store.ts', 'server/research/sources.ts', 'server/research/text.ts', 'server/research/structure.ts',
  'server/research/indexer.ts', 'server/research/parsers.ts', 'server/research/jobs.ts', 'server/research/worker.ts',
  'server/research/enrichment.ts', 'server/research/pdf-parser.ts',
];
async function hashes(base, paths) {
  return Object.fromEntries(await Promise.all(paths.map(async file => [file, sha(await readFile(join(base, file)))])));
}
async function code(root) {
  const dirty = Boolean(git(root, 'status', '--porcelain'));
  if (args.compiled || profile === 'full') assert.ok(!dirty, 'Compiled or full trials require clean, committed trees');
  const optional = git(root, 'ls-files', '--', 'server/research/pdfjs.ts', 'server/scheduling/*.ts');
  const paths = optional ? [...files, ...optional.split('\n')] : files;
  const result = { sha: git(root, 'rev-parse', 'HEAD'), dirty, sources: await hashes(root, paths) };
  if (args.compiled) {
    const manifest = 'dist-server/release.json';
    const release = JSON.parse(await readFile(join(root, manifest), 'utf8'));
    for (const build of release.web ? [release, release.web] : [release]) {
      assert.equal(build.git_sha, result.sha, 'Release identity does not match checkout');
      assert.equal(build.dirty, false, 'Dirty release');
    }
    assert.match(release.build_id, /^[a-f0-9]{64}$/);
    result.build_id = release.build_id;
    result.compiled = await hashes(root, [manifest, ...paths.filter(file => file.endsWith('.ts'))
      .map(file => file.replace(/^server\//, 'dist-server/').replace(/\.ts$/, '.js'))]);
  }
  return result;
}
async function identity() {
  const parts = ['', '.worker', '.verify', '.resources', '.corpus'].map(part => 'benchmark-processing-matrix' + part + '.mjs');
  parts.push('processing-corpus.mjs', '../docs/processing-corpus.json', '../tests/support/fixtures.mjs');
  if (paired) {
    // A Git checkout must be clean. An archive requires its explicit revision,
    // a matching source digest and the exact packaged server and worker bytes.
    const release = await verifyRelease(candidate);
    assert.match(release.git_sha, /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i);
    assert.ok(release.dirty === false || release.dirty === null, 'Dirty release');
    const digest = sha(await readFile(worker));
    assert.equal(digest, release.processing.binaries.find(b => b.name === 'ferae-processing-worker')?.sha256);
    return { candidate: release, driver: await hashes(driver, [...parts, 'release.mjs']),
      worker_sha256: digest };
  }
  return {
    baseline: await code(baseline), candidate: await code(candidate),
    driver: await hashes(driver, parts), worker_sha256: arms.some(a => plans[a].length || a === 'H') ? sha(await readFile(worker)) : null,
  };
}

function stats(numbers) {
  assert.ok(numbers.length && numbers.every(Number.isFinite));
  const sorted = numbers.toSorted((a, b) => a - b);
  const rank = p => sorted[Math.ceil(p * sorted.length) - 1];
  return { n: sorted.length, min: sorted[0], p50: rank(.5), p95: rank(.95),
    p99: sorted.length >= 100 ? rank(.99) : null, max: sorted.at(-1) };
}
function summarize(runs) {
  const measurements = new Map();
  function record(name, value) {
    if (!measurements.has(name)) measurements.set(name, []);
    measurements.get(name).push(value);
  }
  for (const run of runs) {
    const { pipeline, resources } = run;
    record('pipeline.ms', pipeline.wall_ms);
    record('pipeline.files_s', pipeline.files * 1000 / pipeline.wall_ms);
    record('pipeline.jobs_s', pipeline.jobs * 1000 / pipeline.wall_ms);
    record('pipeline.wal_bytes', pipeline.wal_bytes);
    record('pipeline.gc_ms', pipeline.gc_ms.reduce((a, b) => a + b, 0));
    record('process_lifetime.ms', run.process_lifetime_ms);
    for (const tree of ['application', 'database', 'rust']) {
      for (const field of ['cpu_ms', 'peak_rss', 'read_bytes', 'write_bytes', 'rchar', 'wchar', 'syscr', 'syscw']) {
        if (resources[tree][field] !== null) record(tree + '.' + field, resources[tree][field]);
      }
    }
    for (const row of run.stages) {
      const key = [row.section, row.group, row.stage].join('.');
      record(key + '.ms', row.elapsed_ms);
      record(key + '.cpu_ms', row.node_cpu_ms);
    }
    for (const job of run.jobs) {
      record('job.' + job.group + '.' + job.target + '.ms', job.run_ms);
      record('queue.' + job.group + '.' + job.target + '.ms', job.wait_ms);
    }
  }
  return Object.fromEntries([...measurements].map(([key, values]) => [key, stats(values)]));
}

// Compare per-round medians. Keep the raw ranges and order, including regressions.
// This is a noise check for exploration, never an automatic enablement rule.
function compareRounds(runs) {
  const rounds = new Map(runs.map(run => [run.arm + run.round, summarize([run])]));
  const comparisons = {};
  for (const arm of arms.slice(1)) {
    const reference = arm === 'B' ? 'A' : 'B';
    if (!arms.includes(reference)) continue;
    const pair = {};
    for (const metric of Object.keys(rounds.get(arm + 1))) {
      if (!['pipeline.ms', 'application.cpu_ms', 'application.peak_rss', 'application.write_bytes',
        'database.cpu_ms', 'pipeline.wal_bytes'].includes(metric) &&
        !/^pipeline\.[^.]+\.leased_assembly_publish\.ms$/.test(metric) &&
        !/^warm_replay\.[^.]+\.(split|bind|epub_and_ranges|pdf_bbox|pdf_blocks|markdown_ast)\.ms$/.test(metric)) continue;
      const values = runs.filter(r => r.arm === arm).map(({ round }) => ({
        reference: rounds.get(reference + round)[metric]?.p50, trial: rounds.get(arm + round)[metric]?.p50,
      }));
      if (values.some(v => !Number.isFinite(v.trial) || !v.reference)) continue;
      const control = stats(values.map(v => v.reference)), treatment = stats(values.map(v => v.trial));
      pair[metric] = {
        values, reduction_pct: (1 - treatment.p50 / control.p50) * 100,
        all_round_medians_lower: values.length >= 3 ? treatment.max < control.min : null,
      };
    }
    comparisons[arm + '_vs_' + reference] = pair;
  }
  return comparisons;
}

function environment(arm, data, url) {
  const env = {};
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'LD_LIBRARY_PATH']) if (process.env[key]) env[key] = process.env[key];
  Object.assign(env, {
    NODE_ENV: 'test', FERAE_INTEGRATION_TESTS: '1', FERAE_BATCH_SLOTS: '1', FERAE_PROCESSING_SLOTS: '1',
    RUN_WORKER: 'false', INDEX_ENRICHMENT_ENABLED: 'true', DATABASE_POOL_SIZE: '12',
    DATABASE_URL: url.href, MASTER_KEY: randomBytes(32).toString('base64'), DATA_DIR: data,
    FERAE_PROCESSING_ROOT: data, FERAE_PROCESSING_WORKER: worker,
  });
  if (arm === 'H') env.FERAE_PROCESSING_POLICY = 'auto';
  else if (arm !== 'A') {
    for (const key of ['file', 'text', 'structure', 'epub', 'pdf_text']) {
      env['FERAE_' + key.toUpperCase() + '_PROCESSOR'] = plans[arm].includes(key) ? 'rust' : 'legacy';
    }
  }
  return env;
}

const admin = new pg.Client({ connectionString: database.href });
let postgres, current;
async function trial(arm, round, phase, input) {
  const schema = 'processing_matrix_' + randomUUID().replaceAll('-', '');
  const url = new URL(database);
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  const data = await mkdtemp(join(tmpdir(), 'processing-matrix-'));
  let created = false;
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    created = true;
    await admin.query('CREATE TABLE ' + schema + '.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
    const begin = performance.now();
    const child = fork(join(driver, 'benchmark-processing-matrix.worker.mjs'), [], {
      cwd: arm === 'A' ? baseline : candidate, env: environment(arm, data, url),
      // Pin before Node starts so V8 threads and all processing children inherit the mask.
      execPath: appCpus ? 'taskset' : process.execPath,
      execArgv: [...(appCpus ? ['-c', appCpus, process.execPath] : []),
        '--max-old-space-size=' + args['heap-mib'], ...(args.compiled ? [] : ['--import', 'tsx'])], serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    current = child;
    let stop, resources, results, failure;
    child.on('error', error => { failure = error; });
    child.on('message', message => {
      try {
        if (message.type === 'start') { stop = sample(child.pid, postgres, workerPath); child.send('ok'); }
        else if (message.type === 'stop') { resources = stop(); stop = null; child.send('ok'); }
        else if (message.type === 'result') results = message.results;
      } catch (error) { failure = error; child.kill(); }
    });
    const closed = new Promise(resolve => child.once('close', (code, signal) => resolve(code ?? signal)));
    const samples = paired ? 3 : profile === 'full' ? [7, 7, 6][round - 1] : 1;
    child.send({ schema, input, compiled: args.compiled, profile: phase, samples, arm, rust: plans[arm] });
    const code = await closed;
    current = undefined;
    if (stop) { try { stop(); } catch { /* Child exit retains the original error below. */ } }
    if (failure) throw failure;
    assert.equal(code, 0, arm + ' child failed, ' + String(code));
    assert.ok(resources && results, 'Incomplete resource or sample report');
    if (appCpus) {
      const allowed = results.affinity.split(',').flatMap(range => {
        const [first, last = first] = range.split('-').map(Number);
        return Array.from({ length: last - first + 1 }, (_, i) => first + i);
      });
      assert.deepEqual(new Set(allowed), new Set(appCpus.split(',').map(Number)), 'Application CPU mask was clipped');
    }
    const usedRust = input.some(item => {
      const selected = results.plans[item.file].processors;
      return selected.file === 'rust' ||
        (selected.text === 'rust' && ['markdown', 'latex', 'csv'].includes(item.format)) ||
        (selected.structure === 'rust' && ['markdown', 'epub'].includes(item.format)) ||
        (selected.epub === 'rust' && item.format === 'epub');
    });
    assert.equal(resources.rust.observed > 0, usedRust, 'Observed worker binary does not match the active plan');
    assert.equal(results.pipeline.jobs, results.jobs.length);
    assert.equal(input.length, Object.keys(results.output).length);
    return { arm, round, phase, process_lifetime_ms: performance.now() - begin, ...results, resources };
  } finally {
    try { if (created) await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); }
    finally { await rm(data, { recursive: true, force: true }); }
  }
}

const started = new Date().toISOString();
const sources = await identity();
const workerPath = sources.worker_sha256 && await realpath(worker);
if (arms.includes('H')) {
  const check = spawnSync('git', ['-C', candidate, 'grep', '-q', 'PROCESSING_POLICY', '--', 'server/processing']);
  assert.equal(check.status, 0, 'H requires automatic planning in the candidate. Use --arms ABCDEFGI for pre-policy measurements');
}
if (profile === 'full') assert.notEqual(sources.baseline.sha, sources.candidate.sha, 'A and B require distinct pinned application checkouts');
const sourcesOfInput = args.local ? await localEntries() : entries;
const dataset = await corpus(resolve(args.corpus ?? corpusRoot), profile, sourcesOfInput);
const poppler = spawnSync('pdftotext', ['-v'], { encoding: 'utf8' });
assert.equal(poppler.status, 0);
const proc = async name => (await readFile(name, 'utf8')).trim();
const report = {
  kind: paired ? 'ferae-processing-pair-v1' : 'processing-module-matrix-v1', started, profile, arms, sources,
  controls: { runtime: args.compiled ? 'dist-server' : 'tsx', plans, batch_slots: 1, processing_slots: 1, pool: 12, old_space_mib: Number(args['heap-mib']),
    ...(paired && { paired_rounds: Number(args.paired), warm_replays: 3, small_or_multichunk_replays: 1 }),
    node: process.version, poppler: (poppler.stdout || poppler.stderr).split('\n')[0], cpu: cpus()[0].model,
    requested_app_cpus: appCpus, affinity: (await proc('/proc/self/status')).match(/^Cpus_allowed_list:\s*(.*)$/m)[1],
    cpu_max: await proc('/sys/fs/cgroup/cpu.max'), memory_max: await proc('/sys/fs/cgroup/memory.max') },
  corpus: dataset.map(({ group, file, format, bytes, sha256, pages }) =>
    ({ group, file, format, bytes, sha256, bbox_sha256: pages?.map(sha) })),
  input_profile: args.local ? 'generated' : 'public-documents',
  notices: sourcesOfInput.map(({ file, source, notice }) => ({ file, source, notice })),
  runs: [], status: 'incomplete', summary: {},
};
await mkdir(dirname(path), { recursive: true });
await writeFile(path, JSON.stringify(report) + '\n', { mode: 0o600, flag: 'wx' });
async function save() {
  const temporary = path + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, JSON.stringify(report) + '\n', { mode: 0o600, flag: 'wx' });
  await rename(temporary, path);
}
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
  process.exitCode = 1;
  current?.kill();
});
try {
  await admin.connect();
  const settings = (await admin.query("SELECT current_setting('server_version') AS version,pg_backend_pid() AS pid," +
    "current_setting('synchronous_commit') AS synchronous_commit,current_setting('fsync') AS fsync," +
    "current_setting('full_page_writes') AS full_page_writes")).rows[0];
  postgres = postmaster(settings.pid);
  settings.affinity = (await proc('/proc/' + postgres + '/status')).match(/^Cpus_allowed_list:\s*(.*)$/m)[1];
  delete settings.pid;
  report.controls.postgres = settings;
  assert.ok(settings.fsync === 'on' && settings.synchronous_commit === 'on' && settings.full_page_writes === 'on');
  const phases = profile === 'full' ? [['full', 3], ['cold', 5]] : [[profile, paired ? Number(args.paired) : 1]];
  for (const [phase, repeats] of phases) {
    const input = phase === 'cold' ? dataset.slice(0, 1) : dataset;
    let reference;
    for (let round = 1; round <= repeats; round++) {
      const shift = paired ? 0 : Math.floor((round - 1) * arms.length / repeats);
      const order = [...arms.slice(shift), ...arms.slice(0, shift)];
      if (round % 2 === 0) order.reverse();
      for (const arm of order) {
        assert.ok(!process.exitCode, 'Interrupted');
        report.pending = { arm, round, phase };
        const run = await trial(arm, round, phase, input);
        report.runs.push(run);
        reference ??= run.output;
        assert.deepEqual(run.output, reference, 'Cross-arm source/locator/token/structure/lexical fingerprint mismatch');
        console.log(phase, round, arm, run.pipeline.jobs, 'jobs', Math.round(run.pipeline.wall_ms), 'ms');
      }
      await save();
    }
    if (phase !== 'cold') report.round_comparison = compareRounds(report.runs.filter(r => r.phase === phase));
    report.summary[phase] = Object.fromEntries(arms.map(a => [a,
      summarize(report.runs.filter(r => r.arm === a && r.phase === phase))]));
  }
  assert.deepEqual(await identity(), sources, 'A checkout, driver, or binary changed during the series');
  delete report.pending;
  report.status = 'passed';
  report.complete_matrix = !args.local && profile === 'full' && Object.keys(plans).every(arm => arms.includes(arm));
  report.completed = new Date().toISOString();
} catch (error) {
  report.status = 'failed';
  report.failure = { kind: error.name, code: error.code };
  throw error;
} finally {
  try { await admin.end(); }
  finally { await save(); }
}
