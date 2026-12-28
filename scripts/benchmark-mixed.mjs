#!/usr/bin/env node
// Actual authenticated HTTP/SQL under one saturated processing slot. This is not
// an import pipeline, browser-rendering or OS/database-cache-cold benchmark.
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { readFile, readdir, readlink, realpath, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { cpus } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';
import { benchmarkReference } from './benchmark-reference.mjs';

const { values: options } = parseArgs({ options: {
  reference: { type: 'string' }, 'server-cpus': { type: 'string' }, matched: { type: 'boolean' },
  'fixed-arrivals': { type: 'boolean' }, 'unique-queries': { type: 'boolean' },
  diagnose: { type: 'boolean' }, smoke: { type: 'boolean' },
} });
requireDisposableDatabase();
const database = new URL(process.env.DATABASE_URL);
if (process.env.FERAE_INTEGRATION_TESTS !== '1' || !/^\/[a-zA-Z0-9_]+_test$/.test(database.pathname) ||
    database.hash || database.search || !['127.0.0.1', 'localhost', '[::1]'].includes(database.hostname)) {
  throw new Error('Use a local disposable *_test DATABASE_URL without overrides and FERAE_INTEGRATION_TESTS=1');
}

if (process.platform !== 'linux') throw new Error('Mixed benchmark resource sampling requires Linux');
// taskset may narrow a requested mask if some CPUs are unavailable. Check the
// effective mask independently from the coordinator, which may use a separate CPU.
const cpuOptions = process.argv.slice(2).filter((arg) => arg === '--server-cpus' || arg.startsWith('--server-cpus='));
const requested = options['server-cpus'];
if (cpuOptions.length && (cpuOptions.length !== 1 || !/^(?:0|[1-9]\d*)(?:,(?:0|[1-9]\d*))*$/.test(requested))) {
  throw new Error('Use --server-cpus=0,1 with distinct Linux CPU numbers');
}
const expandMask = mask => mask.split(',').flatMap(part => {
  const [first, last = first] = part.split('-').map(Number); return Array.from({ length: last - first + 1 }, (_, i) => first + i);
});
const allowed = status => status.match(/^Cpus_allowed_list:\s*([0-9,-]+)$/m)?.[1];
const available = allowed(await readFile('/proc/self/status', 'utf8'));
const cpusForServer = requested ? requested.split(',').map(Number).sort((a, b) => a - b) : expandMask(available).slice(0, 2);
if (new Set(cpusForServer).size !== cpusForServer.length || !cpusForServer.every(Number.isSafeInteger)) {
  throw new Error('Invalid or duplicate server CPU');
}
const affinity = cpusForServer.join(',');
const matchesMask = mask => !!mask && expandMask(mask).join(',') === affinity;
if (requested && !matchesMask(allowed(execFileSync('taskset', ['-c', affinity, 'cat', '/proc/self/status'], { encoding: 'utf8' })))) {
  throw new Error('Requested server CPU mask is unavailable');
}
const root = resolve('work/benchmarks/mixed');
const baseline = await benchmarkReference(options.reference);
const matched = options.matched ?? false;
const fixed = options['fixed-arrivals'] ?? false;
const diagnose = options.diagnose ?? false;
const unique = options['unique-queries'] ?? false;
if (unique && (!matched || !fixed)) throw new Error('--unique-queries requires --matched --fixed-arrivals');
if (fixed && !matched) throw new Error('--fixed-arrivals requires --matched');
const pairIntervalMs = 250;
const comparePositions = matched || Boolean(baseline);
const readingEndpoints = ['blocks', 'position', comparePositions ? 'position_save' : 'recent'];
const endpoints = [...readingEndpoints, 'search'];
const binary = resolve(process.env.FERAE_PROCESSING_WORKER ?? 'target/release/ferae-processing-worker');
const referenceCookie = baseline
  ? JSON.parse(await readFile(join(baseline.root, 'docs/openapi.json'), 'utf8')).components.securitySchemes.session.name
  : null;
if (baseline && !/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(referenceCookie ?? '')) throw new Error('Invalid reference session cookie');
const digest = value => createHash('sha256').update(value).digest('hex');
const sourceFiles = ['scripts/benchmark-reference.mjs', 'scripts/benchmark-mixed.mjs', 'scripts/benchmark-mixed-worker.ts', 'server/app.ts', 'server/auth.ts', 'server/access.ts',
  'server/research/text.ts', 'server/processing/text.ts', 'server/research/indexer.ts', 'server/research/search.ts', 'server/routes/research.ts', 'server/reading/routes.ts', binary];
if (diagnose) sourceFiles.push('scripts/benchmark-mixed-diagnostics.mjs');
const sourceHashes = async () => Object.fromEntries(await Promise.all(sourceFiles.map(async file => [file === binary ? 'processing-worker' : file, digest(await readFile(file))])));
const measuredFiles = await sourceHashes();
const applicationSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const schema = 'mixed_' + randomUUID().replaceAll('-', '');
const workspace = randomUUID(), user = randomUUID(), token = randomBytes(32).toString('base64url');
const url = new URL(database); url.searchParams.set('options', `-csearch_path=${schema},public`);
const workerPath = requested ? await realpath(binary) : null;
const postgresPid = Number(process.env.FERAE_BENCH_POSTGRES_PID);
if (!Number.isInteger(postgresPid) || postgresPid < 2 || !(await readFile(`/proc/${postgresPid}/comm`, 'utf8')).trim().startsWith('postgres')) throw new Error('Provide the existing disposable PostgreSQL parent PID as FERAE_BENCH_POSTGRES_PID');
const tickRate = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }));
const modes = baseline ? ['baseline-ts', 'optimized-ts', 'rust'] : ['optimized-ts', 'rust'];
const smoke = options.smoke ?? false;
const repeats = smoke ? 1 : baseline ? 3 : 4;
const coldSamples = smoke ? 1 : fixed ? 20 : 6, perEndpoint = smoke ? 2 : 20;
await mkdir(root, { recursive: true });
const scratch = await mkdtemp(join(root, 'run-'));
const environment = {
  PATH: process.env.PATH, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH, LANG: process.env.LANG,
  NODE_ENV: 'test', DATABASE_URL: url.href, DATA_DIR: scratch, FERAE_INTEGRATION_TESTS: '1',
  MASTER_KEY: randomBytes(32).toString('base64'), PUBLIC_ORIGIN: 'http://127.0.0.1', WEBAUTHN_RP_ID: '127.0.0.1',
  FERAE_LOCAL_MODE: '0', RUN_WORKER: 'false', FERAE_MIXED_REFERENCE: baseline?.root,
  FERAE_MIXED_SCHEMA: schema, FERAE_MIXED_WORKSPACE: workspace, FERAE_MIXED_USER: user, FERAE_MIXED_TOKEN: token,
  FERAE_MIXED_DIAGNOSE: diagnose ? '1' : '0', FERAE_MIXED_MATCHED: matched ? '1' : '0',
  FERAE_PROCESSING_WORKER: binary, FERAE_PROCESSING_ROOT: scratch, FERAE_PROCESSING_POLICY: 'configured',
  FERAE_PROCESSING_SLOTS: '1', FERAE_BATCH_SLOTS: '1', DATABASE_POOL_SIZE: '12',
};
let active;
let activeSampling;
function child(seed = false, mode = 'optimized-ts') {
  const process = spawn('taskset', ['-c', affinity, globalThis.process.execPath, '--import', 'tsx', 'scripts/benchmark-mixed-worker.ts', ...(seed ? ['--seed'] : [])], {
    env: { ...environment, FERAE_MIXED_MODE: mode, FERAE_TEXT_PROCESSOR: mode === 'rust' ? 'rust' : 'legacy' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let stderr = '';
  process.stdout.on('data', () => {});
  process.stderr.on('data', bytes => { stderr = (stderr + bytes).slice(-8000); });
  const messages = new Map(); const waiters = new Map();
  process.on('message', value => {
    if (!value || typeof value.kind !== 'string') return;
    const waiter = waiters.get(value.kind);
    if (waiter) { waiters.delete(value.kind); waiter.resolve(value); } else messages.set(value.kind, value);
  });
  const done = new Promise(resolveDone => process.on('close', (code, signal) => {
    for (const waiter of waiters.values()) waiter.reject(new Error(`Benchmark child exited ${code ?? signal}: ${stderr}`));
    waiters.clear(); resolveDone({ code, signal, stderr });
  }));
  const result = { process, done, wait: async kind => {
    if (messages.has(kind)) return messages.get(kind);
    let timeout;
    try { return await Promise.race([new Promise((resolve, reject) => waiters.set(kind, { resolve, reject })),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error(`Child timed out waiting for ${kind}: ${stderr}`)), 120_000); })]); }
    finally { clearTimeout(timeout); waiters.delete(kind); }
  } };
  active = result; return result;
}

async function snapshot(appPid) {
  const rows = (await Promise.all((await readdir('/proc')).filter(name => /^\d+$/.test(name)).map(async name => {
    try { const stat = await readFile(`/proc/${name}/stat`, 'utf8'); const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return { pid: Number(name), parent: Number(fields[1]), key: `${name}:${fields[19]}`, cpu: (Number(fields[11]) + Number(fields[12])) * 1000 / tickRate,
        name: stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')) };
    } catch { return null; }
  }))).filter(Boolean);
  const roots = [{ kind: 'application', ids: new Set([appPid]) }, { kind: 'database', ids: new Set([postgresPid]) }];
  const result = [];
  for (const root of roots) {
    let previous;
    do { previous = root.ids.size; for (const row of rows) if (root.ids.has(row.parent)) root.ids.add(row.pid); } while (previous !== root.ids.size);
    for (const row of rows.filter(row => root.ids.has(row.pid))) {
      try {
        const status = await readFile(`/proc/${row.pid}/status`, 'utf8');
        const io = await readFile(`/proc/${row.pid}/io`, 'utf8').catch(() => null);
        const verify = requested && root.kind === 'application';
        const rust = verify && row.pid !== appPid && (await readlink(`/proc/${row.pid}/exe`).catch(() => null)) === workerPath;
        result.push({ ...row, ...(verify ? { mask: allowed(status), rust } : {}), kind: root.kind, rss: Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0) * 1024,
          read_bytes: io === null ? null : Number(io.match(/^read_bytes:\s+(\d+)/m)?.[1] ?? 0),
          write_bytes: io === null ? null : Number(io.match(/^write_bytes:\s+(\d+)/m)?.[1] ?? 0) });
      } catch { /* Exited between /proc reads; previous counters remain. */ }
    }
  }
  return result;
}
function sampler(appPid) {
  const initial = new Map(), last = new Map();
  const proof = { cpus: affinity, server_samples: 0, descendant_samples: 0, rust_samples: 0, mismatches: 0 };
  const peaks = { application: 0, database: 0, sum_rss: 0 };
  let stopped = false, samples = 0;
  async function capture(first = false) {
    const rows = await snapshot(appPid); const rss = { application: 0, database: 0 };
    for (const row of rows) {
      if (requested && row.kind === 'application') {
        if (row.pid === appPid) proof.server_samples++;
        else proof.descendant_samples++;
        if (row.rust) proof.rust_samples++;
        if (!matchesMask(row.mask)) proof.mismatches++;
      }
      if (first) initial.set(row.key, row);
      last.set(row.key, row); rss[row.kind] += row.rss;
    }
    peaks.application = Math.max(peaks.application, rss.application); peaks.database = Math.max(peaks.database, rss.database);
    peaks.sum_rss = Math.max(peaks.sum_rss, rss.application + rss.database); samples++;
  }
  return { async start() { await capture(true); return { loop: (async () => { while (!stopped) { await delay(100); await capture(); } })() }; },
    async finish(loop) { stopped = true; await loop; await capture();
      const totals = {};
      for (const kind of ['application', 'database']) {
        const rows = [...last.values()].filter(row => row.kind === kind);
        const count = field => rows.some(row => row[field] === null) ? null : rows.reduce((sum, row) => sum + Math.max(0, row[field] - (initial.get(row.key)?.[field] ?? 0)), 0);
        totals[kind] = { cpu_ms: count('cpu'), disk_read_bytes: count('read_bytes'), disk_write_bytes: count('write_bytes'), observed_processes: rows.length, names: [...new Set(rows.map(row => row.name))] };
      }
      if (!peaks.application || !peaks.database) throw new Error('Unavailable resource sampling must not appear as zero');
      return { interval_ms: 100, samples, peak_rss_bytes: peaks, counters: totals, ...(requested ? { affinity: proof } : {}) };
    } };
}
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
const statistics = values => ({ samples: values.length, median_ms: percentile(values, .5), p95_ms: percentile(values, .95), maximum_ms: Math.max(...values) });
// Every section is present in all 1,000 documents. Reserve three distinct
// keywords for warm-up so no measured search can hit a prior page in this arm.
const queries = unique ? Array.from({ length: 63 }, (_, i) => 'section ' + (i + 20))
  : ['燃气轮机', 'blade cooling', 'research topic 12'];
let seeded;
let referenceOutput;
async function run(mode, cache, repeat) {
  const instance = child(false, mode);
  const ready = await instance.wait('ready');
  if (requested && !matchesMask(allowed(await readFile(`/proc/${instance.process.pid}/status`, 'utf8')))) {
    throw new Error('Server affinity differs from --server-cpus');
  }
  const base = `http://127.0.0.1:${ready.port}`;
  const session = mode === 'baseline-ts' ? referenceCookie : 'ferae_session';
  const headers = { cookie: `${session}=${token}`, origin: 'http://127.0.0.1' };
  const samples = Object.fromEntries(endpoints.map(kind => [kind, []]));
  // Restore identical position inputs before each arm, outside the timed window.
  const versions = new Map();
  if (comparePositions) {
    const rows = await admin.query(`UPDATE ${schema}.reading_positions SET progress=0.5,version=1 WHERE user_id=$1 RETURNING document_id,version`, [user]);
    for (const row of rows.rows) versions.set(row.document_id, row.version);
  }
  const failures = [];
  const arrivals = [], timedRequests = [];
  let epoch, nextSequence = 0;
  let activeRequests = 0, maxActive = 0;
  async function request(kind, index, measured) {
    const document = seeded.documents[index % seeded.documents.length];
    const path = kind === 'blocks' ? `/api/v1/documents/${document.document_id}/blocks?limit=50` : kind === 'position' || kind === 'position_save' ? `/api/v1/documents/${document.document_id}/position`
      : kind === 'recent' ? '/api/v1/reading/recent?limit=6' : `/api/v1/search?mode=fulltext&q=${encodeURIComponent(queries[(index + (unique && measured ? 3 : 0)) % queries.length])}&limit=20`;
    const sequence = fixed && measured ? nextSequence++ : undefined;
    const start = performance.now();
    maxActive = Math.max(maxActive, ++activeRequests);
    try {
      const save = kind === 'position_save' ? { method: 'PUT', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ revision_id: document.revision_id, version: versions.get(document.document_id), ...(mode === 'baseline-ts' && !matched ? {} : { operation_id: randomUUID() }),
          progress: .5, locator: { type: 'markdown', start_line: 50 + (index % 2), revision_id: document.revision_id } }) } : { headers };
      const response = await fetch(base + path, { ...save, signal: AbortSignal.timeout(60_000) });
      const body = await response.json();
      if (response.status !== 200) throw new Error(`HTTP ${response.status}: ${body.error?.code ?? 'unknown'}`);
      if (kind === 'blocks' && (body.items.length !== 50 || body.revision_id !== document.revision_id)) throw new Error('Invalid reading blocks');
      if (kind === 'position_save') {
        if (body.version !== versions.get(document.document_id) + 1 || body.revision_id !== document.revision_id || body.progress !== .5) throw new Error('Invalid versioned progress write');
        versions.set(document.document_id, body.version);
      }
      if (kind === 'position' && (body.progress !== .5 || (body.conflicts?.length ?? 0) !== 0)) throw new Error('Invalid saved position');
      if (kind === 'recent' && body.items.length !== 6) throw new Error('Invalid recent reading');
      if (kind === 'search' && (body.items.length !== 20 || body.items.some(item => !item.title.startsWith('Benchmark document ')))) throw new Error('Invalid search results');
    } catch (error) { failures.push({ kind, measured, error: error instanceof Error ? error.message : String(error) }); }
    finally {
      activeRequests--;
      if (measured) {
        const finish = performance.now();
        samples[kind].push(finish - start);
        // Completion order matches endpoint_samples_ms. The zero-based dispatch
        // sequence is independent of the document index, especially on cold runs.
        if (fixed) timedRequests.push({ endpoint: kind, sequence, scheduled_ms: Math.floor(sequence / 2) * pairIntervalMs,
          started_ms: start - epoch, finished_ms: finish - epoch });
      }
    }
  }
  const resources = sampler(instance.process.pid);
  const { loop: sampling } = await resources.start();
  activeSampling = () => resources.finish(sampling);
  const start = performance.now(); const clientCpu = process.cpuUsage();
  instance.process.send({ kind: 'start' }); await instance.wait('started');
  if (cache === 'warm') {
    for (let i = 0; i < 3; i++) await Promise.all([request(readingEndpoints[i], i, false), request('search', i, false)]);
  }
  if (fixed) {
    // The coordinating process never waits for the previous response to
    // schedule the next pair. Record actual start times as well as latency.
    epoch = performance.now();
    const pending = [];
    const pairs = cache === 'warm' ? perEndpoint * 3 : 2;
    for (let i = 0; i < pairs; i++) {
      if (i) await delay(Math.max(0, epoch + i * pairIntervalMs - performance.now()));
      arrivals.push(performance.now() - epoch);
      if (cache === 'warm') pending.push(request(readingEndpoints[i % 3], i, true), request('search', i, true));
      else if (!i) pending.push(request('blocks', 0, true), request('search', 0, true));
      else pending.push(request('position', 0, true), request(readingEndpoints[2], 0, true));
    }
    await Promise.all(pending);
  } else if (cache === 'warm') {
    for (let i = 0; i < perEndpoint * 3; i++) await Promise.all([request(readingEndpoints[i % 3], i, true), request('search', i, true)]);
  } else {
    await Promise.all([request('blocks', 0, true), request('search', 0, true)]);
    await Promise.all([request('position', 0, true), request(readingEndpoints[2], 0, true)]);
  }
  const requestWindow = performance.now() - start;
  instance.process.send({ kind: 'stop' });
  const finished = await instance.wait('finished');
  const processingWindow = performance.now() - start;
  const resourceResult = await resources.finish(sampling);
  const resourceWindow = performance.now() - start;
  const usage = process.cpuUsage(clientCpu);
  activeSampling = undefined;
  const exit = await instance.done; active = undefined;
  if (exit.code !== 0 || finished.processing.failure || !finished.processing.tasks) throw new Error(`Processing load failed: ${finished.processing.failure ?? exit.stderr}`);
  if (requested) {
    const proof = resourceResult.affinity;
    if (!proof.server_samples || proof.mismatches || (mode === 'rust' && !proof.rust_samples)) {
      throw new Error('Server or processor CPU affinity could not be verified');
    }
  }
  if (finished.processing.output_sha256 !== (referenceOutput ??= finished.processing.output_sha256)) throw new Error('Processing arms differ in block/token output');
  if (finished.processing.input_sha256 !== seeded.processing_input_sha256) throw new Error('Processing corpus changed');
  const result = { mode, cache, repeat, ...(diagnose ? {diagnostics: finished.diagnostics} : {}), ...(fixed ? { pair_arrivals_ms: arrivals, max_in_flight: maxActive, timed_requests: timedRequests } : {}), request_window_ms: requestWindow, processing_window_ms: processingWindow, resource_window_ms: resourceWindow, endpoint_samples_ms: samples,
    endpoints: Object.fromEntries(Object.entries(samples).map(([key, values]) => [key, statistics(values)])), failures,
    failure_rate: failures.length / (Object.values(samples).reduce((sum, values) => sum + values.length, 0) + (cache === 'warm' ? 6 : 0)),
    processing: { ...finished.processing, timing: statistics(finished.processing.times_ms), tasks_per_second: finished.processing.tasks * 1000 / processingWindow },
    resources: resourceResult, client_cpu_ms: (usage.user + usage.system) / 1000 };
  console.log(`${cache} ${mode} #${repeat}: search P95 ${result.endpoints.search.p95_ms.toFixed(1)} ms; processing ${result.processing.tasks} tasks; failures ${failures.length}`);
  return result;
}
const admin = new pg.Client({ connectionString: database.href });
const results = [];
const reportPath = join(root, (diagnose ? 'diagnostics-' : '') + (unique ? 'unique-' : '') + (smoke ? 'smoke.json' : fixed ? 'fixed.json' : 'report.json'));
let owned = false;
try {
  await admin.connect();
  await admin.query('BEGIN'); await admin.query('SELECT pg_advisory_xact_lock(7631001)');
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public'); await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query(`CREATE SCHEMA ${schema}`); await admin.query('COMMIT'); owned = true;
  console.log('Seeding isolated 1,000-document / 100,000-block corpus');
  const seed = child(true); seeded = await seed.wait('seeded'); const seedExit = await seed.done; active = undefined;
  if (seedExit.code !== 0) throw new Error(seedExit.stderr);
  for (let repeat = 0; repeat < repeats; repeat++) for (const mode of [...modes.slice(repeat % modes.length), ...modes.slice(0, repeat % modes.length)]) {
    results.push(await run(mode, 'warm', repeat + 1)); await writeFile(reportPath + '.partial', JSON.stringify(results));
  }
  for (let repeat = 0; repeat < coldSamples; repeat++) for (const mode of [...modes.slice(repeat % modes.length), ...modes.slice(0, repeat % modes.length)]) {
    results.push(await run(mode, 'process-cold', repeat + 1)); await writeFile(reportPath + '.partial', JSON.stringify(results));
  }
  const summaries = modes.map(mode => ({ mode,
    warm: Object.fromEntries(endpoints.map(kind => [kind, statistics(results.filter(r => r.mode === mode && r.cache === 'warm').flatMap(r => r.endpoint_samples_ms[kind]))])),
    process_cold: Object.fromEntries(endpoints.map(kind => [kind, statistics(results.filter(r => r.mode === mode && r.cache === 'process-cold').flatMap(r => r.endpoint_samples_ms[kind]))])),
  }));
  if (JSON.stringify(await sourceHashes()) !== JSON.stringify(measuredFiles)) throw new Error('Measured sources or worker binary changed during benchmark; refusing comparison');
  baseline?.verify();
  const report = { kind: smoke ? 'mixed-http-smoke-not-acceptance' : 'mixed-http-under-saturated-index-preparation', application_sha: applicationSha, baseline_sha: baseline?.sha ?? null, baseline_application: baseline ? 'reference-checkout' : null, reading_endpoints: readingEndpoints,
    files: measuredFiles,
    baseline_text_sha256: baseline ? digest(await readFile(baseline.text)) : null, machine: { platform: process.platform, arch: process.arch, node: process.version, cpu: cpus()[0].model,
      application_affinity: affinity, coordinator_affinity: available, postgres_affinity: (await readFile(`/proc/${postgresPid}/status`, 'utf8')).match(/^Cpus_allowed_list:\s*(.*)$/m)?.[1],
      cgroup_cpu_max: (await readFile('/sys/fs/cgroup/cpu.max', 'utf8')).trim(), cgroup_memory_max: (await readFile('/sys/fs/cgroup/memory.max', 'utf8')).trim(), postgres_version: seeded.database_version },
    fixture: { documents: 1000, source_blocks: 100000, long_multilingual_titles: 10, corpus_sha256: seeded.corpus_sha256, processing_input_sha256: seeded.processing_input_sha256, processing_utf16_units: seeded.processing_utf16_units, processing_output_sha256: referenceOutput },
    workload: { matched, ...(unique ? {unique_queries: true} : {}), ...(diagnose ? {diagnostics: 'includes warmup, Node wall times include pool and event loop delays'} : {}), processing_slots: 1, ...(fixed ? { pair_interval_ms: pairIntervalMs } : { http_concurrency: 2 }), optimized_preparation_yield_every_records: 16, optimized_fingerprint_yield_every_records: 16,
      warm_repeats: repeats, warm_samples_per_reading_endpoint_per_repeat: perEndpoint, warm_search_samples_per_repeat: perEndpoint * 3, cold_server_processes_per_arm: coldSamples, pool_size: 12, queries },
    caveats: [baseline
      ? 'The baseline serves the shared endpoints from its original Fastify checkout. All servers use the same upgraded schema and preseeded documents. Position inputs are reset before every arm.'
      : 'Both arms run the current Fastify application and the same 16-record scheduling policy.',
      'The corpus is tokenized during setup before timing begins.',
      'One continuously saturated split/tokenize slot; task count varies with throughput. No durable imports, uploads, PDFs, index publication or models in this load.',
      ...(baseline ? [matched
        ? 'All arms yield every 16 records and send operation IDs.'
        : 'Only the reference uses synchronous preparation and whole-array fingerprinting without operation IDs.'] : []),
      'Rust includes an independent worker process with asynchronous Node handoff; TypeScript remains in-process. Results include offloading/scheduling benefits and are not a pure language-only comparison.',
      'HTTP latency includes TCP/auth/SQL/serialization/client parsing and event-loop contention; does not measure browser rendering.',
      'Warm timing excludes three route warmups. Process-cold is a new application/worker, with shared OS/PostgreSQL caches retained; the remaining reading routes follow the first blocks/search pair.',
      'Task/resource counters include warmup and the task drained after requests finish. Request, processing and resource windows are separate; throughput uses the complete processing window.',
      fixed ? 'Measured request pairs arrive every 250 ms without waiting for earlier responses. Cold runs schedule two pairs per fresh application. Samples are measured from dispatch.' :
      'Each endpoint uses closed-loop clients with at most two requests in flight; this is not a fixed-arrival-rate saturation capacity test.',
      '100 ms /proc sampling can miss short peaks/final counters. Sum of PostgreSQL RSS double-counts shared pages and is not physical-memory usage. Inaccessible disk counters are null.',
      'PostgreSQL is an external process tree; its entire counters may include other clients. Run without concurrent tests/builds; shared-host noise remains.',
      requested ? 'Server and sampled descendant process masks checked against --server-cpus. Short-lived processes can escape sampling. Coordinator and PostgreSQL masks are recorded separately.' :
      'CPU affinity constrains the application to two CPUs; PostgreSQL retains its recorded affinity inside the same outer cgroup limits. No default processor is enabled.'],
    summaries, results, failures: results.reduce((sum, result) => sum + result.failures.length, 0) };
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
  await rm(reportPath + '.partial', { force: true }); console.log(`Report: ${reportPath}`);
} finally {
  if (activeSampling) await activeSampling();
  if (active) {
    if (active.process.connected) active.process.send({ kind: 'stop' }, () => {});
    await Promise.race([active.done, delay(5000)]);
    if (active.process.exitCode === null && active.process.signalCode === null) active.process.kill('SIGTERM');
    await active.done;
  }
  if (owned) { await admin.query('ROLLBACK'); await admin.query(`DROP SCHEMA ${schema} CASCADE`); }
  await admin.end(); await rm(scratch, { recursive: true, force: true });
}
