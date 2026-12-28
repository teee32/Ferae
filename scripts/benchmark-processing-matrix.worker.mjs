// Invoked only by benchmark-processing-matrix.mjs with a fresh schema and a private data root.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { monitorEventLoopDelay, PerformanceObserver } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import { setTimeout as delay, setImmediate as yieldTurn } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';
import { sha } from './benchmark-processing-matrix.corpus.mjs';
import { verifier } from './benchmark-processing-matrix.verify.mjs';

assert.ok(process.send, 'Launch through the matrix driver');
requireDisposableDatabase();
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
const [{ schema, samples, input, compiled, profile, arm, rust }] = await once(process, 'message');
assert.match(schema, /^processing_matrix_[a-f0-9]{32}$/);
assert.equal(new URL(process.env.DATABASE_URL).searchParams.get('options'), '-csearch_path=' + schema + ',public');
const load = name => import(pathToFileURL(resolve(compiled ? 'dist-server' : 'server', name + (compiled ? '.js' : '.ts'))).href);
const { db, migrate, closeDb } = await load('db');
const { closeProcessingWorker } = await load('processing/client');
const { processingPlan, withProcessingContext } = await load('processing/context');
const { startResearchWorker } = await load('research/worker');
const uploads = await load('uploads/store');
const user = { id: randomUUID(), workspace_id: randomUUID(), name: 'Matrix', role: 'owner' };
const affinity = (await readFile('/proc/self/status', 'utf8')).match(/^Cpus_allowed_list:\s*(.*)$/m)[1];
const results = { affinity, stages: [], output: {}, plans: {}, faults: {}, jobs: [] };
function trace(stage, detail) {
  if (profile === 'smoke') console.error(arm, stage, detail, Math.round(process.memoryUsage().heapUsed / 1024 ** 2), 'MiB heap');
}

function stopwatch(item, section, iteration) {
  return async (stage, fn) => {
    const cpu = process.cpuUsage(), start = performance.now();
    const result = await fn();
    const elapsed_ms = performance.now() - start;
    const { user, system } = process.cpuUsage(cpu);
    results.stages.push({ group: item.group, file: item.file, section, iteration, stage, elapsed_ms, node_cpu_ms: (user + system) / 1000 });
    return result;
  };
}
const untimed = (_stage, fn) => fn();
const communicate = async type => {
  const ack = once(process, 'message');
  process.send({ type });
  assert.equal((await ack)[0], 'ok');
};
async function upload(item, time, bad = false) {
  trace('upload', item.group);
  const hash = await time('client_hash', () => sha(item.data));
  assert.equal(hash, item.sha256);
  const session = await time('upload_prepare', () => uploads.createUpload(user, {
    filename: item.file, byte_size: item.bytes, sha256: bad ? '0'.repeat(64) : hash,
  }));
  if (item.group === 'multichunk') assert.ok(session.total_chunks > 1);
  for (let i = 0; i < session.total_chunks; i++) {
    const chunk = await time('chunk_view', () => item.data.subarray(i * session.chunk_bytes, (i + 1) * session.chunk_bytes));
    const digest = await time('chunk_hash', () => sha(chunk));
    if (bad) {
      await assert.rejects(uploads.receiveChunk(user, session.id, i, '0'.repeat(64), Readable.from([chunk])),
        { code: 'CHUNK_HASH_MISMATCH' });
    }
    await time('receive_chunk', () => uploads.receiveChunk(user, session.id, i, digest, Readable.from([chunk])));
  }
  await time('enqueue_assembly', () => uploads.completeUpload(user, session.id));
  // Legacy assembly is private to processNextUpload. This inclusive clock has identical
  // boundaries for both implementations: lease, assembly, fsync, publication and parse enqueue.
  assert.equal(await time('leased_assembly_publish', () => uploads.processNextUpload()), true);
  const saved = await time('receipt', () => uploads.uploadDto(user, session.id));
  if (bad) {
    assert.equal(saved.status, 'failed');
    assert.equal(saved.error.code, 'UPLOAD_HASH_MISMATCH');
    return;
  }
  assert.equal(saved.status, 'completed', saved.error?.code);
  item.document_id = saved.result.id;
  item.revision_id = saved.result.revision_id;
  item.session_id = session.id;
}

const cost = item => ['markdown', 'epub'].includes(item.format) ? 3 : 2;
async function drain(expected) {
  const stop = await startResearchWorker();
  const begin = performance.now();
  let previous;
  try {
    for (;;) {
      if (profile === 'smoke') {
        const { rows: [job] } = await db.query("SELECT r.filename,coalesce(j.payload->>'target',j.kind) AS target " +
          "FROM research_jobs j JOIN document_revisions r ON r.id=j.revision_id WHERE j.status='running' LIMIT 1");
        if (job && previous !== job.filename + '/' + job.target) {
          previous = job.filename + '/' + job.target;
          trace('worker', previous);
        }
      }
      const { rows: [state] } = await db.query(
        "SELECT count(*)::int n,count(*) FILTER (WHERE status='succeeded')::int done," +
        "count(*) FILTER (WHERE status='running')::int active," +
        "max(error_code) FILTER (WHERE status NOT IN ('succeeded','queued','running')) failure," +
        "count(*) FILTER (WHERE status NOT IN ('succeeded','queued','running'))::int failed FROM research_jobs");
      assert.equal(state.failed, 0, state.failure ?? 'Terminal job failed');
      assert.ok(state.n <= expected && state.active <= 1, 'Unexpected job or batch concurrency');
      if (state.done === expected) break;
      if (performance.now() - begin > 30 * 60_000) throw new Error('Queue timeout');
      await delay(20);
    }
  } finally { await stop(); }
}

async function sweep() {
  await migrate();
  assert.equal((await db.query('SELECT current_schema() s')).rows[0].s, schema);
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'matrix')", [user.workspace_id]);
  await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'matrix','owner')", [user.id, user.workspace_id]);
  const verify = await verifier(load, db);
  let previous = 0;
  if (profile !== 'cold') {
    const warmup = { ...input[0], file: 'warmup.md' };
    await upload(warmup, untimed);
    await drain(cost(warmup));
    previous = cost(warmup);
  }
  const gc = [], loop = monitorEventLoopDelay({ resolution: 10 });
  const observer = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) gc.push({ start_ms: entry.startTime, duration_ms: entry.duration });
  });
  observer.observe({ entryTypes: ['gc'] });
  loop.enable();
  const lsn = (await db.query('SELECT pg_current_wal_insert_lsn() lsn')).rows[0].lsn;
  await communicate('start');
  const start = performance.now();
  for (const item of input) await upload(item, stopwatch(item, 'pipeline', 0));
  const originals = performance.now();
  const expected = input.reduce((n, item) => n + cost(item), previous);
  await drain(expected);
  const finish = performance.now();
  loop.disable();
  await communicate('stop');
  const wal = await db.query('SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),$1)::text n', [lsn]);
  await yieldTurn();
  observer.disconnect();
  results.pipeline = {
    wall_ms: finish - start, originals_ms: originals - start, drain_ms: finish - originals, wal_bytes: Number(wal.rows[0].n),
    gc_ms: gc.filter(e => e.start_ms >= start && e.start_ms < finish).map(e => e.duration_ms),
    loop: { n: loop.count, p95_ms: loop.count ? loop.percentile(95) / 1e6 : null, max_ms: loop.count ? loop.max / 1e6 : null },
    files: input.length, jobs: expected - previous, bytes: input.reduce((n, item) => n + item.bytes, 0),
  };
  const jobs = (await db.query(
    "SELECT j.revision_id,j.processing_plan,j.attempts,a.status,coalesce(j.payload->>'target',j.kind) target," +
    "extract(epoch FROM (a.started_at-j.created_at))::float8*1000 wait_ms," +
    "extract(epoch FROM (a.finished_at-a.started_at))::float8*1000 run_ms " +
    "FROM research_jobs j JOIN research_job_attempts a ON a.job_id=j.id ORDER BY a.started_at")).rows;
  assert.equal(jobs.length, expected);
  for (const item of input) {
    const { format, bytes } = item;
    const plan = processingPlan({ format, bytes });
    for (const [key, value] of Object.entries(plan.processors)) {
      if (arm !== 'H') assert.equal(value, rust.includes(key) ? 'rust' : 'legacy');
      else assert.ok(['legacy', 'rust'].includes(value));
    }
    const { rows: [row] } = await db.query(
      'SELECT u.processing_plan,r.storage_path,r.hash FROM upload_sessions u JOIN document_revisions r ON r.id=u.revision_id ' +
      'WHERE u.id=$1 AND r.id=$2 AND r.document_id=$3', [item.session_id, item.revision_id, item.document_id]);
    assert.equal(row.hash, item.sha256);
    assert.deepEqual(row.processing_plan, plan);
    const attempts = jobs.filter(job => job.revision_id === item.revision_id);
    assert.deepEqual(attempts.map(j => j.target).sort(), cost(item) === 3 ? ['lexical', 'parse', 'structure'] : ['lexical', 'parse']);
    for (const job of attempts) {
      assert.equal(job.status, 'succeeded');
      assert.equal(job.attempts, 1);
      assert.deepEqual(job.processing_plan, plan);
      results.jobs.push({ file: item.file, group: item.group, target: job.target, wait_ms: job.wait_ms, run_ms: job.run_ms });
    }
    item.plan = row.processing_plan;
    item.path = row.storage_path;
    results.plans[item.file] = item.plan;
    // Verify outside the pipeline window. Then replay identical module inputs with
    // the pinned plan. No network, scheduler or SQL is in the adapter timing.
    trace('first_replay', item.group);
    const reference = await verify(item, stopwatch(item, 'first_replay', 0), true);
    results.output[item.file] = reference;
    const n = profile === 'cold' ? 0 : ['small', 'multichunk'].includes(item.group) ? 1 : samples;
    for (let i = 1; i <= n; i++) {
      trace('warm_replay', item.group);
      const result = await verify(item, stopwatch(item, 'warm_replay', i), false);
      assert.deepEqual(result.identity, reference.identity, 'Nondeterministic processor output: ' + item.file);
    }
  }

  await upload({ ...input[0], file: 'rejected.md' }, untimed, true);
  const { rows: [counts] } = await db.query('SELECT (SELECT count(*)::int FROM documents) docs,' +
    '(SELECT count(*)::int FROM document_revisions) revisions,(SELECT count(*)::int FROM research_jobs) jobs');
  assert.deepEqual(counts, { docs: input.length + (previous ? 1 : 0), revisions: input.length + (previous ? 1 : 0), jobs: expected });
  const { splitSource } = await load('processing/text');
  const specimen = 'A'.repeat(1799) + '😀‍👩\r\n\ud800e\u0301\udfff';
  const parts = await withProcessingContext(2, sha(Buffer.from(specimen, 'utf16le')), () => splitSource(specimen), input[0].plan);
  assert.deepEqual(parts, [{ text: specimen.slice(0, 1800), start: 0, end: 1800 },
    { text: specimen.slice(1800), start: 1800, end: specimen.length }]);
  await assert.rejects(async () => withProcessingContext(1, input[0].sha256, async () => {}, { ...input[0].plan, protocol: -1 }),
    { code: 'processing_version_unavailable' });
  for (let i = 0; i < Math.ceil((counts.docs + 1) / 20); i++) await uploads.cleanupUploads();
  assert.equal((await db.query('SELECT count(*)::int n FROM upload_sessions WHERE cleaned_at IS NULL OR reserved_bytes<>0')).rows[0].n, 0);
  assert.ok(!(await readdir(process.env.DATA_DIR)).some(name => name.startsWith('.processing-')));
  for (const item of input) assert.equal(sha(await readFile(item.path)), item.sha256);
  results.faults = { bad_chunk_retried: 1, bad_assembly_rejected: 1, rejected_version: 1, surrogate_boundaries: 1, residual_uploads: 0 };
}

try { await sweep(); }
finally { closeProcessingWorker(); await closeDb(); }
// A full replay can exceed the IPC buffer. Flush the report before closing the channel.
await new Promise((resolve, reject) => {
  process.send({ type: 'result', results }, error => error ? reject(error) : resolve());
});
process.disconnect();
