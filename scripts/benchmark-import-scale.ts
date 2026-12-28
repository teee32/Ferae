import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm, statfs, writeFile } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import type { LightMyRequestResponse } from 'fastify';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';

// This exercises actual durable upload/parse/publication jobs, not direct SQL
// fixture insertion. Upload transport uses the production store functions;
// browser/network/rate-limit timing is deliberately not claimed.
requireDisposableDatabase();
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
const argument = (name: string, fallback: string) => process.argv[process.argv.indexOf(name) + 1] && process.argv.includes(name)
  ? process.argv[process.argv.indexOf(name) + 1]! : fallback;
const count = Number(argument('--files', '1000'));
const repeats = Number(argument('--repeats', '3'));
const processors = argument('--processors', 'legacy');
assert.ok(Number.isInteger(count) && count >= 2 && count <= 1000);
assert.ok(Number.isInteger(repeats) && repeats >= 1 && repeats <= 10);
assert.ok(['legacy', 'rust', 'compare'].includes(processors));
assert.ok(!process.argv.includes('--child') || processors !== 'compare');
const blocksPerFile = 100;
const root = resolve('work/benchmarks/import-scale');
const reportPath = resolve(argument('--report', `${root}/report.json`));
const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const event = (value: Record<string, unknown>) => process.stdout.write(JSON.stringify(value) + '\n');
function fixture(ordinal: number): Buffer {
  return Buffer.from(Array.from({ length: blocksPerFile }, (_, block) => {
    const prefix = `File ${String(ordinal).padStart(4, '0')} block ${String(block).padStart(4, '0')} 中文😀 `;
    const filler = 'research blade cooling heat transfer evidence ';
    return (prefix + filler.repeat(30)).slice(0, 1098) + '\n\n';
  }).join(''));
}
const filename = (ordinal: number) => `scale-${String(ordinal).padStart(4, '0')}.md`;

// Both entry points use these exact fixtures, faults and data-integrity checks.
// The single-slot CLI and the explicit scheduler experiment each check their
// own capacity. No command line flag can relax the original CLI's assertion.
export async function runImportTrial(checkBatch: (peak: number, db: pg.Pool) => void | Promise<object>) {
  const originalUrl = process.env.DATABASE_URL!;
  const schema = `import_scale_${randomUUID().replaceAll('-', '')}`;
  const data = resolve(root, schema);
  process.env.DATA_DIR = data;
  process.env.FERAE_PROCESSING_ROOT = data;
  process.env.RUN_WORKER = 'false';
  process.env.INDEX_ENRICHMENT_ENABLED = 'true';
  for (const module of ['FILE', 'TEXT', 'STRUCTURE', 'EPUB', 'PDF_TEXT']) process.env[`FERAE_${module}_PROCESSOR`] = processors;
  const admin = new pg.Client({ connectionString: originalUrl });
  let connected = false; let schemaCreated = false;
  let closeDatabase: (() => Promise<void>) | undefined;
  try {
  await admin.connect(); connected = true;
  await admin.query(`CREATE SCHEMA ${schema}`);
  schemaCreated = true;
  await admin.query(`CREATE TABLE ${schema}.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())`);
  const isolated = new URL(originalUrl); isolated.searchParams.set('options', `-csearch_path=${schema},public`);
  process.env.DATABASE_URL = isolated.href;
  const { db, migrate, closeDb } = await import('../server/db.js'); closeDatabase = closeDb;
  const [{ createApp }, { config }, { hashToken }, imports, uploads, { startResearchWorker }, { parseSource }, { blockId }, { closeProcessingWorker }] = await Promise.all([
    import('../server/app.js'), import('../server/config.js'), import('../server/auth.js'),
    import('../server/imports/store.js'), import('../server/uploads/store.js'), import('../server/research/worker.js'),
    import('../server/research/sources.js'), import('../server/research/text.js'), import('../server/processing/client.js'),
  ]);
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  let stopWorker: (() => Promise<void>) | undefined;
  let stopAssembly = false;
  let assembly: Promise<void> | undefined;
  let assemblyError: unknown;
  let monitor: Promise<void> | undefined;
  let monitorError: unknown;
  let stopMonitor = false;
  const startedAt = new Date().toISOString();
  const failure = { injected_chunk_hash_rejections: 0, retried_cancelled_uploads: 0, unexpected_upload_failures: 0 };
  const faultHandling = { cancelled_upload_retry_ms: 0, rejected_chunk_ms: 0 };
  try {
    await migrate();
    assert.equal(parseSource(fixture(0).toString('utf8'), filename(0), 'markdown').length, blocksPerFile);
    const workspace = randomUUID();
    const user = { id: randomUUID(), workspace_id: workspace, name: 'Disposable scale import', role: 'owner' as const };
    await db.query('INSERT INTO workspaces(id,name) VALUES($1,$2)', [workspace, user.name]);
    await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,'owner')", [user.id, workspace, user.name]);
    const token = randomBytes(32).toString('base64url');
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '2 hours')", [randomUUID(), user.id, hashToken(token)]);
    const headers = { cookie: `ferae_session=${token}`, origin: config.publicOrigin };
    app = await createApp({ logger: false });
    await app.ready();
    const fileBytes = fixture(0).length; // Fixed-width ordinal fields keep every fixture the same size.
    const body = { items: Array.from({ length: count }, (_, ordinal) => ({ filename: filename(ordinal), byte_size: fileBytes })) };
    const key = randomUUID();
    event({ event: 'timing_started', files: count, started_at: new Date().toISOString() });
    const start = performance.now();
    const manifest = await app.inject({ method: 'POST', url: '/api/v1/import-batches', headers: { ...headers, 'idempotency-key': key }, payload: body });
    assert.equal(manifest.statusCode, 201, manifest.body);
    const batchId = manifest.json().id as string;
    const replay = await app.inject({ method: 'POST', url: '/api/v1/import-batches', headers: { ...headers, 'idempotency-key': key }, payload: body });
    assert.equal(replay.statusCode, 201, replay.body); assert.equal(replay.json().id, batchId);
    const items: { id: string; filename: string; ordinal: number }[] = [];
    for (let offset = 0; offset < count; offset += 100) {
      const page: LightMyRequestResponse = await app.inject({ url: `/api/v1/import-batches/${batchId}?offset=${offset}&limit=100`, headers });
      assert.equal(page.statusCode, 200, page.body); items.push(...page.json().items);
    }
    assert.equal(items.length, count);
    assert.equal(Number((await db.query('SELECT count(*) FROM upload_sessions')).rows[0].count), 0);
    // The standard upload-route timer is closed. A single continuous pump below
    // invokes the same leased assembler, excluding route timer/network pacing.
    await app.close(); app = undefined;
    const manifestMs = performance.now() - start;
    stopWorker = await startResearchWorker();
    assembly = (async () => {
      while (!stopAssembly) {
        if (!await uploads.processNextUpload()) await delay(10);
      }
    })().catch(error => { assemblyError = error; });
    let activeMax = 0; let runningBatchMax = 0; let queueMax = 0;
    let indexedMs: number | undefined; let restarted = false; let restartMs = 0; let lastProgress = 0;
    let interrupted: { id: string; attempts: number } | undefined;
    // A running count can describe a job whose COMMIT already won the race
    // with shutdown. Hold a *pre-publication* parse until the real worker's
    // abort has been signalled. Never stop an idle worker and count it as recovery.
    async function interruptParse(): Promise<boolean> {
      const client = await db.connect();
      let stopping: Promise<void> | undefined;
      try {
        await client.query('BEGIN');
        const job = (await client.query<{ id: string; attempts: number; revision_id: string }>(`
          SELECT j.id,j.attempts,j.revision_id FROM research_jobs j WHERE j.queue='batch'
            AND j.kind='parse' AND j.status='running' AND NOT j.cancel_requested
            AND NOT EXISTS (SELECT 1 FROM document_indexes i WHERE i.revision_id=j.revision_id)
          FOR UPDATE OF j SKIP LOCKED LIMIT 1`)).rows[0];
        if (job && !(await client.query('SELECT FROM document_indexes WHERE revision_id=$1', [job.revision_id])).rowCount) {
          interrupted = { id: job.id, attempts: job.attempts };
          stopping = stopWorker!();
        }
      } finally {
        try { await client.query('ROLLBACK'); } finally { client.release(); }
      }
      if (!stopping) return false;
      await stopping;
      stopWorker = undefined;
      return true;
    }
    monitor = (async () => {
      while (!stopMonitor) {
        const state = (await db.query(`SELECT
          (SELECT count(*)::int FROM upload_sessions WHERE status IN ('uploading','assembling')) AS active,
          (SELECT count(*)::int FROM research_jobs WHERE queue='batch' AND status='running') AS running,
          (SELECT count(*)::int FROM research_jobs WHERE status='queued') AS queued,
          (SELECT count(*)::int FROM document_indexes) AS indexed`)).rows[0];
        activeMax = Math.max(activeMax, state.active); runningBatchMax = Math.max(runningBatchMax, state.running); queueMax = Math.max(queueMax, state.queued);
        if (state.indexed === count && indexedMs === undefined) indexedMs = performance.now() - start;
        if (count >= 10 && !restarted && state.indexed >= Math.floor(count / 3) && state.running > 0) {
          const restartStart = performance.now();
          if (await interruptParse()) {
            restarted = true;
            await delay(100); stopWorker = await startResearchWorker(); restartMs = performance.now() - restartStart;
          }
        }
        if (performance.now() - lastProgress > 5000) { event({ event: 'progress', elapsed_ms: Math.round(performance.now() - start), ...state }); lastProgress = performance.now(); }
        await delay(!restarted && count >= 10 && state.indexed >= Math.floor(count / 3) && state.indexed < count ? 25 : 250);
      }
    })().catch(error => { monitorError = error; });
    let next = 0; let uploadFailure: unknown; const uploadTimes: number[] = []; const hashes: string[] = [];
    const uploadSlot = async () => {
      for (;;) {
        if (uploadFailure) throw uploadFailure;
        if (monitorError) throw monitorError;
        const ordinal = next++; if (ordinal >= count) return;
        const item = items[ordinal]!; const bytes = fixture(ordinal); const digest = hash(bytes); hashes[ordinal] = digest;
        const uploadInput = { filename: item.filename, byte_size: bytes.length, sha256: digest, import_item_id: item.id };
        const begin = performance.now(); let upload = await uploads.createUpload(user, uploadInput);
        if (ordinal === 0) {
          const handlingStart = performance.now();
          await uploads.cancelUpload(user, String(upload.id));
          await imports.retryItem(user, batchId, item.id);
          upload = await uploads.createUpload(user, uploadInput); failure.retried_cancelled_uploads++;
          faultHandling.cancelled_upload_retry_ms = performance.now() - handlingStart;
        }
        if (ordinal === 1) {
          const handlingStart = performance.now();
          await assert.rejects(uploads.receiveChunk(user, String(upload.id), 0, '0'.repeat(64), Readable.from([bytes])), { code: 'CHUNK_HASH_MISMATCH' });
          failure.injected_chunk_hash_rejections++;
          faultHandling.rejected_chunk_ms = performance.now() - handlingStart;
        }
        await uploads.receiveChunk(user, String(upload.id), 0, digest, Readable.from([bytes]));
        await uploads.completeUpload(user, String(upload.id));
        for (;;) {
          if (uploadFailure) throw uploadFailure;
          if (assemblyError) throw assemblyError;
          if (monitorError) throw monitorError;
          const saved = await uploads.uploadDto(user, String(upload.id));
          if (saved.status === 'completed') break;
          if (saved.status === 'failed') { failure.unexpected_upload_failures++; throw new Error(`Upload failed: ${JSON.stringify(saved.error)}`); }
          if (performance.now() - begin > 120000) throw new Error('Upload timeout');
          await delay(20);
        }
        if (ordinal === count - 1) {
          assert.equal((await uploads.createUpload(user, uploadInput)).id, upload.id);
          assert.equal((await uploads.completeUpload(user, String(upload.id))).status, 'completed');
        }
        uploadTimes.push(performance.now() - begin);
      }
    };
    const slots = await Promise.allSettled(Array.from({ length: 2 }, async () => {
      try { await uploadSlot(); } catch (error) { uploadFailure = error; throw error; }
    }));
    const slotFailures = slots.filter(result => result.status === 'rejected').map(result => result.reason);
    if (slotFailures.length) throw new AggregateError(slotFailures, 'An import upload slot failed');
    const uploadedMs = performance.now() - start;
    stopAssembly = true; await assembly;
    let jobs: { kind: string; status: string; count: number }[] = [];
    for (;;) {
      if (monitorError) throw monitorError;
      jobs = (await db.query('SELECT kind,status,count(*)::int AS count FROM research_jobs GROUP BY kind,status ORDER BY kind,status')).rows;
      const failures = jobs.filter(job => ['failed', 'cancelled', 'waiting_authorization'].includes(job.status));
      if (failures.length) throw new Error(`Unexpected durable job outcomes: ${JSON.stringify(failures)}`);
      if (jobs.reduce((n, job) => n + (job.status === 'succeeded' ? job.count : 0), 0) === count * 3 && jobs.every(job => job.status === 'succeeded')) break;
      if (performance.now() - start > 30 * 60 * 1000) throw new Error('Durable queue timeout');
      await delay(100);
    }
    const completedMs = performance.now() - start;
    event({ event: 'timing_finished', elapsed_ms: completedMs });
    stopMonitor = true; await monitor;
    await stopWorker(); stopWorker = undefined;
    const cleanupStart = performance.now();
    // Production cleanup deliberately handles at most twenty receipts per pass.
    for (let pass = 0; pass < Math.ceil((count + 1) / 20) + 2; pass++) {
      await uploads.cleanupUploads();
      if (!Number((await db.query('SELECT count(*) FROM upload_sessions WHERE cleaned_at IS NULL')).rows[0].count)) break;
    }
    const cleanupMs = performance.now() - cleanupStart;
    const totals = (await db.query(`SELECT
      (SELECT count(*)::int FROM documents) AS documents,
      (SELECT count(*)::int FROM document_revisions) AS revisions,
      (SELECT count(*)::int FROM source_blocks) AS source_blocks,
      (SELECT count(*)::int FROM source_lexical_indexes) AS lexical_blocks,
      (SELECT count(*)::int FROM document_enrichments WHERE target='structure') AS structures,
      (SELECT count(*)::int FROM document_enrichments WHERE target='lexical') AS lexical_indexes,
      (SELECT count(*)::int FROM research_jobs WHERE kind NOT IN ('parse','index_enrichment')) AS paid_or_other_jobs,
      (SELECT count(*)::int FROM research_job_attempts WHERE status='interrupted') AS interrupted_attempts,
      (SELECT count(*)::int FROM upload_sessions WHERE status='completed') AS completed_uploads,
      (SELECT coalesce(sum(reserved_bytes),0)::bigint FROM upload_sessions) AS reserved_bytes`)).rows[0];
    assert.equal(totals.documents, count); assert.equal(totals.revisions, count); assert.equal(totals.completed_uploads, count);
    assert.equal(totals.source_blocks, count * blocksPerFile); assert.equal(totals.lexical_blocks, count * blocksPerFile);
    assert.equal(totals.structures, count); assert.equal(totals.lexical_indexes, count); assert.equal(totals.paid_or_other_jobs, 0);
    assert.equal(Number(totals.reserved_bytes), 0); assert.ok(activeMax <= 2);
    const scheduling = await checkBatch(runningBatchMax, db);
    if (count >= 10) { assert.ok(restarted, 'Full run must actually restart the executor'); assert.ok(totals.interrupted_attempts > 0, 'Restart must interrupt an active attempt before claiming recovery'); }
    if (count >= 10) {
      assert.ok(interrupted);
      const recovered = await db.query(`SELECT 1 FROM research_job_attempts a JOIN research_job_attempts b
        ON a.job_id=b.job_id AND b.attempt>a.attempt AND b.lease_owner<>a.lease_owner
        WHERE a.job_id=$1 AND a.attempt=$2 AND a.status='interrupted' AND a.finished_at IS NOT NULL
          AND b.status='succeeded' AND b.finished_at IS NOT NULL`, [interrupted.id, interrupted.attempts]);
      assert.equal(recovered.rowCount, 1, 'The actual interrupted parse must succeed with a new lease');
    }
    const records = (await db.query(`SELECT i.ordinal,i.filename,r.id,r.hash,r.storage_path,x.fingerprint,x.block_count,
      (SELECT count(*)::int FROM source_blocks b WHERE b.revision_id=r.id) AS actual_blocks,
      (SELECT array_agg(b.id ORDER BY b.ordinal) FROM source_blocks b WHERE b.revision_id=r.id) AS block_ids
      FROM import_batch_items i JOIN document_revisions r ON r.id=i.revision_id JOIN document_indexes x ON x.revision_id=r.id
      WHERE i.batch_id=$1 ORDER BY i.ordinal`, [batchId])).rows;
    assert.equal(records.length, count);
    for (const row of records) {
      const original = await readFile(row.storage_path); assert.equal(hash(original), hashes[row.ordinal]); assert.equal(row.hash, hashes[row.ordinal]);
      const blocks = parseSource(original.toString('utf8'), row.filename, 'markdown').map(block => ({ ...block, locator: { ...block.locator, revision_id: row.id } }));
      assert.equal(row.fingerprint, hash(JSON.stringify(blocks))); assert.equal(row.block_count, blocksPerFile); assert.equal(row.actual_blocks, blocksPerFile);
      assert.deepEqual(row.block_ids, blocks.map((block, ordinal) => blockId(row.id, ordinal, block.text)));
    }
    app = await createApp({ logger: false }); await app.ready();
    for (let offset = 0; offset < count; offset += 100) {
      const page: LightMyRequestResponse = await app.inject({ url: `/api/v1/import-batches/${batchId}?offset=${offset}&limit=100`, headers });
      assert.equal(page.statusCode, 200, page.body); assert.ok(page.json().items.every((item: { stage: string; saved: boolean }) => item.stage === 'ready' && item.saved));
    }
    const search = await app.inject({ url: '/api/v1/search?q=blade%20cooling&mode=fulltext&limit=20', headers });
    assert.equal(search.statusCode, 200, search.body); assert.equal(search.json().items.length, 20);
    const timingRows = (await db.query(`SELECT j.kind,coalesce(j.payload->>'target','parse') AS target,
      extract(epoch FROM (a.finished_at-a.started_at))*1000 AS elapsed_ms
      FROM research_job_attempts a JOIN research_jobs j ON j.id=a.job_id WHERE a.status='succeeded'`)).rows;
    const stageTimes: Record<string, number[]> = {};
    for (const row of timingRows) (stageTimes[row.target] ??= []).push(Number(row.elapsed_ms));
    const storage = (await db.query(`SELECT sum(pg_total_relation_size(c.oid))::text AS schema_relation_bytes
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relkind IN ('r','m')`, [schema])).rows[0];
    const report = { status: 'passed', ...(scheduling && { scheduling }), started_at: startedAt, application_sha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      files: count, blocks_per_file: blocksPerFile, bytes_per_file: fixture(0).length, total_input_bytes: fixture(0).length * count,
      fixture_sha256: { first: hashes[0], last: hashes.at(-1), ordered_file_hash_list: hash(hashes.join('\n')) },
      timings_ms: { manifest: manifestMs, originals_saved: uploadedMs, all_source_indexes_observed: indexedMs ?? null, all_parse_structure_lexical_complete: completedMs, graceful_worker_restart: restartMs, post_run_upload_cleanup: cleanupMs },
      upload_latency: statistics(uploadTimes), job_latency: Object.fromEntries(Object.entries(stageTimes).map(([stage, values]) => [stage, statistics(values)])),
      max_observed: { active_uploads: activeMax, running_batch_jobs: runningBatchMax, queued_jobs: queueMax }, totals, jobs, failure,
      graceful_worker_restart: restarted, fault_handling_ms: faultHandling, storage, postgres: (await db.query('SELECT version() AS version')).rows[0].version,
      checks: ['Manifest HTTP idempotency/pagination and no eager upload sessions', 'One cancelled upload retried; one rejected bad chunk retransmitted', 'No duplicate documents/revisions after receipt replay', 'All originals rehashed; every index fingerprint and all source IDs checked', 'All batch items ready and saved through API; full-text search returns twenty real hits', 'No model, embedding or analysis jobs; unchanged upload/resource limits'],
    };
    await mkdir(dirname(reportPath), { recursive: true }); await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
    event({ event: 'result', status: 'passed', elapsed_ms: completedMs, source_blocks: totals.source_blocks });
  } finally {
    stopAssembly = true; stopMonitor = true;
    await Promise.allSettled([monitor, assembly]);
    const shutdown = await Promise.allSettled([stopWorker?.(), app?.close()]);
    closeProcessingWorker();
    const errors = shutdown.filter(result => result.status === 'rejected').map(result => result.reason);
    if (errors.length) { process.exitCode = 1; process.stderr.write(`Benchmark worker/app shutdown failed: ${errors.length} cleanup error(s)\n`); }
  }
  } finally {
    const errors: unknown[] = [];
    try { await closeDatabase?.(); } catch (error) { errors.push(error); }
    try { if (schemaCreated) await admin.query(`DROP SCHEMA ${schema} CASCADE`); } catch (error) { errors.push(error); }
    try { if (connected) await admin.end(); } catch (error) { errors.push(error); }
    try { await rm(data, { recursive: true, force: true }); } catch (error) { errors.push(error); }
    process.env.DATABASE_URL = originalUrl;
    if (errors.length) { process.exitCode = 1; process.stderr.write(`Disposable benchmark cleanup failed: ${errors.length} cleanup error(s)\n`); }
  }
}

function statistics(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return { samples: sorted.length, median: sorted[Math.floor(sorted.length / 2)], p95: sorted[Math.ceil(sorted.length * 0.95) - 1], min: sorted[0], max: sorted.at(-1) };
}
async function sampleRun(mode: string, repetition: number, tickRate: number) {
  const childReport = resolve(dirname(reportPath), `${repetition}-${randomUUID()}.json`);
  const child = spawn(process.execPath, ['--import', './scripts/env-test.mjs', '--import', 'tsx', 'scripts/benchmark-import-scale.ts', '--child', '--files', String(count), '--processors', mode, '--report', childReport], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let active = false; let finished = false; let output = ''; let stderr = ''; let peakRss = 0; let samples = 0;
  const counters = new Map<number, { cpu_ms: number; read_bytes: number; write_bytes: number }>();
  const initial = new Map<number, { cpu_ms: number; read_bytes: number; write_bytes: number }>();
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString(); let newline: number;
    while ((newline = output.indexOf('\n')) >= 0) {
      const line = output.slice(0, newline); output = output.slice(newline + 1);
      try { const item = JSON.parse(line); if (item.event === 'timing_started') active = true; if (item.event === 'timing_finished') active = false; event({ mode, repetition, ...item }); } catch { process.stdout.write(line + '\n'); }
    }
  });
  child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-12000); });
  const sampling = (async () => {
    while (!finished) {
      if (active) {
        const processes = (await Promise.all((await readdir('/proc')).filter(name => /^\d+$/.test(name)).map(async name => {
          try { const text = await readFile(`/proc/${name}/stat`, 'utf8'); const fields = text.slice(text.lastIndexOf(')') + 2).split(' '); return { id: Number(name), parent: Number(fields[1]), fields }; } catch { return null; }
        }))).filter(item => item !== null);
        const ids = new Set([child.pid]); let size;
        do { size = ids.size; for (const item of processes) if (ids.has(item.parent)) ids.add(item.id); } while (size !== ids.size);
        let rss = 0;
        for (const item of processes.filter(item => ids.has(item.id))) {
          try {
            const [status, io] = await Promise.all([readFile(`/proc/${item.id}/status`, 'utf8'), readFile(`/proc/${item.id}/io`, 'utf8')]);
            rss += Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0) * 1024;
            const value = { cpu_ms: (Number(item.fields[11]) + Number(item.fields[12])) * 1000 / tickRate, read_bytes: Number(io.match(/^read_bytes:\s+(\d+)/m)?.[1] ?? 0), write_bytes: Number(io.match(/^write_bytes:\s+(\d+)/m)?.[1] ?? 0) };
            if (!initial.has(item.id)) initial.set(item.id, value); counters.set(item.id, value);
          } catch { /* Retain earlier samples when a child exits. */ }
        }
        peakRss = Math.max(peakRss, rss); samples++;
      }
      await delay(20);
    }
  })();
  const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  finished = true; await sampling;
  if (code !== 0) throw new Error(`Scale ${mode} repetition ${repetition} failed (${code}): ${stderr}`);
  const result = JSON.parse(await readFile(childReport, 'utf8'));
  const sums = { cpu_ms: 0, read_bytes: 0, write_bytes: 0 };
  for (const [pid, value] of counters) for (const key of Object.keys(sums) as (keyof typeof sums)[]) sums[key] += value[key] - initial.get(pid)![key];
  return { repetition, ...result, application_process_tree: { samples, sampling_interval_ms: 20, peak_rss_bytes: peakRss, ...sums, observed_processes: counters.size } };
}

async function parentRun() {
  await mkdir(root, { recursive: true });
  const disk = await statfs(root); assert.ok(Number(disk.bavail) * Number(disk.bsize) > 3 * 1024 ** 3, 'Benchmark requires at least 3 GiB free without changing upload reserves');
  const tickRate = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim());
  const modes = processors === 'compare' ? ['legacy', 'rust'] : [processors];
  const observations = new Map(modes.map(mode => [mode, [] as Record<string, unknown>[]]));
  const order: string[] = [];
  for (let repetition = 1; repetition <= repeats; repetition++) {
    const sequence = repetition % 2 === 1 ? modes : [...modes].reverse();
    for (const mode of sequence) {
      order.push(mode);
      observations.get(mode)!.push(await sampleRun(mode, repetition, tickRate));
    }
  }
  const sourceHashes: Record<string, string> = {};
  for (const file of ['scripts/benchmark-import-scale.ts', 'server/uploads/store.ts', 'server/research/worker.ts', 'server/research/indexer.ts', 'server/research/enrichment.ts', 'server/research/parsers.ts', 'server/research/text.ts']) sourceHashes[file] = hash(await readFile(file));
  const reports = await Promise.all(modes.map(async mode => {
    const runs = observations.get(mode)!;
    return { kind: 'actual-durable-import-pipeline-scale', full_scale: count === 1000 && repeats >= 3, files: count, blocks_per_file: blocksPerFile, repetitions: repeats,
      processors: { file: mode, text: mode, structure: mode, epub: mode, pdf_text: mode },
      used_modules: ['file', 'text', 'structure'], unused_modules: ['epub', 'pdf_text'],
      worker_sha256: mode === 'rust' ? hash(await readFile(resolve(process.env.FERAE_PROCESSING_WORKER ?? 'target/release/ferae-processing-worker'))) : null,
      source_file_sha256: sourceHashes, node: process.version, cpu: cpus()[0]?.model, logical_cpus: cpus().length, visible_memory_bytes: totalmem(),
      cgroup: { cpu_max: (await readFile('/sys/fs/cgroup/cpu.max', 'utf8')).trim(), memory_max: (await readFile('/sys/fs/cgroup/memory.max', 'utf8')).trim() },
      methodology: ['Fresh child process, disposable PostgreSQL schema and managed-data directory per repetition; no direct insertion of books or source blocks',
        'Production manifest API and authenticated final status/search via Fastify injection; two upload-store callers and one continuous production assembly pump',
        'Actual startResearchWorker: one durable batch consumer with leases, source publication, structure and lexical enrichment; one graceful restart during full runs',
        'Timed from manifest creation through all parse/structure/lexical jobs succeeded; includes controlled faults and worker restart, whose handling durations are also reported; setup/migration and post-run evidence assertions excluded',
        'RSS/CPU/physical I/O sample only application and descendant processors; external PostgreSQL, sampler and Docker daemon are excluded',
        'Sampled peaks and short child lifetimes can be missed; CPU/I/O deltas start at first sampled observation; OS page cache not dropped'],
      limitations: ['One synthetic Markdown workload, one explicitly selected processor configuration; no three-arm Rust speedup attribution',
        'Upload bytes use production store functions; not browser, network throughput, HTTP rate-limiter or route timer cadence acceptance',
        'Graceful executor restart is not an OS/process crash; disk-full, machine restart, and sustained resource pressure are not measured',
        'External PostgreSQL resource usage is not included in the application process tree; not total deployment peak memory',
        'Three batch observations are insufficient for a stable tail; reported P95 is their maximum; mixed reading/search regression is separate'],
      summary: { elapsed_ms: statistics(runs.map(run => (run.timings_ms as { all_parse_structure_lexical_complete: number }).all_parse_structure_lexical_complete)), application_peak_rss_bytes: statistics(runs.map(run => (run.application_process_tree as { peak_rss_bytes: number }).peak_rss_bytes)) }, runs };
  }));
  const corpusHashes = reports.flatMap(report => report.runs.map(run =>
    (run.fixture_sha256 as { ordered_file_hash_list: string }).ordered_file_hash_list));
  assert.equal(new Set(corpusHashes).size, 1, 'Every run must import the same files');
  const report = reports.length === 1 ? reports[0]! : {
    kind: 'paired-durable-import-pipeline-scale', full_scale: reports.every(arm => arm.full_scale),
    arm_order: order, files: count, repetitions_per_arm: repeats, reports,
  };
  await mkdir(dirname(reportPath), { recursive: true }); await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
  event({ event: 'complete', report: reportPath, summary: reports.length === 1 ? reports[0]!.summary : reports.map(arm => ({ mode: arm.processors.text, ...arm.summary })) });
}
if (import.meta.url === pathToFileURL(process.argv[1]!).href) {
  process.env.FERAE_BATCH_SLOTS = '1';
  process.env.FERAE_PROCESSING_SLOTS = '1';
  process.env.FERAE_PROCESSING_POLICY = 'configured';
  if (process.argv.includes('--child')) await runImportTrial(runningBatchMax => { assert.ok(runningBatchMax <= 1); });
  else await parentRun();
}
