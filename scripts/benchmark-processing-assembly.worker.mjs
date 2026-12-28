// One application process, one byte size, a first and a reused assembly.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';
import { assemblyCsv, chunkBytes } from './benchmark-processing-assembly.corpus.mjs';

assert.ok(process.send);
requireDisposableDatabase();
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
const [{ schema, bytes, digest, arm }] = await once(process, 'message');
assert.match(schema, /^assembly_[a-f0-9]{32}$/);
assert.equal(new URL(process.env.DATABASE_URL).searchParams.get('options'), '-csearch_path=' + schema + ',public');
const load = name => import(pathToFileURL(resolve('dist-server', name + '.js')).href);
const { db, migrate, closeDb } = await load('db');
const { processingPlan } = await load('processing/context');
const { closeProcessingWorker } = await load('processing/client');
const store = await load('uploads/store');
const user = { id: randomUUID(), workspace_id: randomUUID(), role: 'owner', name: 'file' };
const affinity = (await readFile('/proc/self/status', 'utf8')).match(/^Cpus_allowed_list:\s*(.*)$/m)[1];
const hash = data => createHash('sha256').update(data).digest('hex');
const csv = assemblyCsv(bytes);
const plan = processingPlan({ format: 'csv', bytes });
assert.equal(hash(csv), digest);
if (arm !== 'H') assert.equal(plan.processors.file, arm === 'B' ? 'legacy' : 'rust');
const paths = new Set(), receipts = [];
const signal = async action => {
  const ack = once(process, 'message');
  process.send({ type: action });
  assert.equal((await ack)[0], 'ok');
};

async function verify(path) {
  let position = 0;
  const checksum = createHash('sha256');
  for await (const part of createReadStream(path)) {
    assert.ok(part.equals(csv.subarray(position, position + part.length)), 'Stored bytes changed');
    checksum.update(part);
    position += part.length;
  }
  assert.equal(position, bytes);
  assert.equal(checksum.digest('hex'), digest);
}

async function publish(phase) {
  const fault = phase === 'bad_digest';
  const key = randomUUID();
  const body = { byte_size: bytes, filename: 'sensors.csv', sha256: fault ? '0'.repeat(64) : digest };
  const begin = performance.now();
  const session = await store.createUpload(user, body, key);
  assert.equal(session.chunk_bytes, chunkBytes);
  assert.equal(session.total_chunks, Math.ceil(bytes / chunkBytes));
  const prepared = performance.now();
  for (let i = 0; i < session.total_chunks; i++) {
    const chunk = csv.subarray(i * chunkBytes, (i + 1) * chunkBytes);
    await store.receiveChunk(user, session.id, i, hash(chunk), Readable.from([chunk]));
  }
  const sent = performance.now();
  const queued = await store.completeUpload(user, session.id);
  const submitted = performance.now();
  assert.equal(queued.status, 'assembling');
  assert.equal(queued.received_bytes, bytes);
  assert.equal(queued.received_chunks.length, session.total_chunks);
  // Compare identity outside the sampled assembly window. A successful
  // digest alone cannot distinguish a move from a second full write.
  const directory = store.uploadDirectory(session.id);
  const chunks = (await readdir(directory)).filter(name => name.endsWith('.chunk'));
  assert.equal(chunks.length, session.total_chunks);
  const inputs = await Promise.all(chunks.map(name => lstat(join(directory, name), { bigint: true })));
  assert.ok(inputs.every(stat => stat.isFile() && stat.nlink === 1n));
  // Anchor the external process sampler and WAL to the production claim, not
  // the fixture's client hashing, upload, receipt validation or idempotent retries.
  const lsn = (await db.query('SELECT pg_current_wal_insert_lsn() lsn')).rows[0].lsn;
  if (!fault) await signal('start');
  const cpu = process.cpuUsage(), start = performance.now();
  const claimed = await store.processNextUpload();
  const finished = performance.now(), duration = process.cpuUsage(cpu);
  if (!fault) await signal('stop');
  assert.equal(claimed, true);
  const wal = (await db.query('SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),$1)::text n', [lsn])).rows[0].n;
  const receipt = await store.uploadDto(user, session.id);
  if (fault) {
    assert.equal(receipt.status, 'failed');
    assert.equal(receipt.error.code, 'UPLOAD_HASH_MISMATCH');
    return;
  }
  assert.equal(receipt.status, 'completed', receipt.error?.code);
  assert.deepEqual((await store.completeUpload(user, session.id)).result, receipt.result);
  assert.equal((await store.createUpload(user, body, key)).id, session.id);
  await assert.rejects(store.createUpload(user, { ...body, filename: 'different.csv' }, key), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.equal(await store.processNextUpload(), false);
  const rows = (await db.query("SELECT s.processing_plan,s.processing_attempts,s.lease_owner,s.lease_until," +
    "r.hash,r.byte_size,r.storage_path,j.status,j.processing_plan job_plan " +
    "FROM upload_sessions s JOIN documents d ON d.id=s.result_document_id AND d.current_revision_id=s.revision_id " +
    "JOIN document_revisions r ON r.id=s.revision_id AND r.document_id=d.id " +
    "JOIN research_jobs j ON j.revision_id=r.id AND j.document_id=d.id AND j.user_id=s.user_id AND j.kind='parse' " +
    "WHERE s.id=$1 AND d.id=$2 AND r.id=$3 AND j.id=$4 AND s.status='completed'",
  [session.id, receipt.result.id, receipt.result.revision_id, receipt.result.job_id])).rows;
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.deepEqual(row.processing_plan, plan);
  assert.deepEqual(row.job_plan, plan);
  assert.equal(row.status, 'queued');
  assert.equal(row.processing_attempts, 1);
  assert.equal(row.lease_owner, null);
  assert.equal(row.lease_until, null);
  assert.equal(row.hash, digest);
  assert.equal(Number(row.byte_size), bytes);
  assert.ok(!paths.has(row.storage_path));
  paths.add(row.storage_path);
  await verify(row.storage_path);
  const asset = await lstat(row.storage_path, { bigint: true });
  assert.ok(asset.isFile() && asset.nlink === 1n);
  const reused = inputs.some(input => input.dev === asset.dev && input.ino === asset.ino);
  if (inputs.length !== 1) assert.equal(reused, false);
  receipts.push({ phase, chunks: queued.total_chunks, reused_chunk: reused, bytes, sha256: digest, upload_prepare_ms: prepared - begin,
    receive_ms: sent - prepared, enqueue_ms: submitted - sent, leased_assembly_publish_ms: finished - start,
    through_publication_ms: finished - begin, observer_setup_ms: start - submitted, node_cpu_ms: (duration.user + duration.system) / 1000, wal_bytes: Number(wal) });
}

// The trigger exists only in a disposable trial schema. It fails the final
// status change after all three dependent rows exist. A sequence gives
// independent proof of that point even though the transaction rolls back.
async function verifyRollback() {
  const data = Buffer.from('sensor,temperature\r\nA,293.15\r\n');
  const digest = hash(data);
  const session = await store.createUpload(user, { filename: 'rollback.csv', sha256: digest, byte_size: data.length });
  for (let attempt = 0; attempt < 2; attempt++) {
    const receipt = await store.receiveChunk(user, session.id, 0, digest, Readable.from([data]));
    assert.deepEqual(receipt.received_chunks, [0]);
    assert.equal(receipt.received_bytes, data.length);
  }
  await store.completeUpload(user, session.id);
  await store.completeUpload(user, session.id);
  await db.query("CREATE SEQUENCE assembly_fault; CREATE FUNCTION fail_publication() RETURNS trigger LANGUAGE plpgsql AS $$" +
    "BEGIN IF EXISTS (SELECT 1 FROM documents d JOIN document_revisions r ON r.document_id=d.id AND r.id=d.current_revision_id " +
    "JOIN research_jobs j ON j.revision_id=r.id AND j.document_id=d.id AND j.kind='parse' " +
    "WHERE d.id=NEW.result_document_id AND r.id=NEW.revision_id) THEN PERFORM nextval('assembly_fault'); " +
    "RAISE EXCEPTION 'injected abort before publication commit'; END IF; RETURN NEW; END $$; " +
    "CREATE TRIGGER fail_publication BEFORE UPDATE ON upload_sessions FOR EACH ROW " +
    "WHEN (OLD.status='assembling' AND NEW.status='completed') EXECUTE FUNCTION fail_publication()");
  assert.equal(await store.processNextUpload(), true);
  const failed = await store.uploadDto(user, session.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error.code, 'UPLOAD_PROCESSING_FAILED');
  assert.deepEqual((await db.query('SELECT is_called,last_value::int FROM assembly_fault')).rows,
    [{ is_called: true, last_value: 1 }]);
}

try {
  await migrate();
  assert.equal((await db.query('SELECT current_schema() s')).rows[0].s, schema);
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'assembly')", [user.workspace_id]);
  await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'test','owner')", [user.id, user.workspace_id]);
  await publish('first');
  await publish('reused');
  await publish('bad_digest');
  await verifyRollback();
  await store.cleanupUploads();
  assert.equal(paths.size, 2);
  for (const path of paths) await verify(path);
  const state = (await db.query('SELECT (SELECT count(*)::int FROM documents) docs,' +
    '(SELECT count(*)::int FROM document_revisions) revisions,(SELECT count(*)::int FROM research_jobs) jobs,' +
    '(SELECT count(*)::int FROM upload_sessions) sessions,' +
    '(SELECT count(*)::int FROM upload_sessions WHERE reserved_bytes<>0 OR cleaned_at IS NULL) remaining')).rows[0];
  assert.deepEqual(state, { docs: 2, revisions: 2, jobs: 2, sessions: 4, remaining: 0 });
  assert.ok(!(await readdir(process.env.DATA_DIR)).some(name => name.startsWith('.processing-')));
  assert.equal((await readdir(join(process.env.DATA_DIR, 'assets'))).length, 2);
  process.send({ type: 'result', receipts, plan, affinity, state });
} finally { closeProcessingWorker(); await closeDb(); }
process.disconnect();
