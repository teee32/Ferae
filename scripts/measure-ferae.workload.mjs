// Only invoked by measure-ferae.mjs in its own schema, on loopback.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { sha } from './work-client.mjs';

const now = () => performance.now();
function distribution(samples) {
  assert.ok(samples.length && samples.every(Number.isFinite));
  const ordered = samples.toSorted((a, b) => a - b);
  const at = p => ordered[Math.ceil(samples.length * p) - 1];
  return { n: samples.length, p50: at(.50), p95: at(.95), max: at(1), samples };
}
async function waitFor(work, timeout = 90_000, interval = 30) {
  const end = now() + timeout;
  while (!process.exitCode && now() < end) {
    const value = await work();
    if (value) return value;
    await delay(interval);
  }
  throw new Error('Timed out waiting for a durable result');
}

// Each row is longer than half the documented 1800-character split limit
// and shorter than the full limit. Both implementations must preserve it.
function article(name, count) {
  const rows = Array.from({ length: count }, (_, i) =>
    name + ' needle' + String(i).padStart(3, '0') + ' ' + 'pressure 流量 17 '.repeat(75));
  const bytes = Buffer.from(rows.map(row => row.trim()).join('\n\n'));
  return { rows: rows.map(row => row.trim()), filename: name + '.md', bytes };
}
async function multipart(api, item) {
  const raw = new FormData();
  raw.set('file', new Blob([item.bytes], { type: 'text/markdown' }), item.filename);
  const reply = await api.request('/documents', { method: 'POST', raw });
  assert.equal(reply.status, 201);
  const doc = await reply.json();
  assert.ok(doc.id && doc.revision_id && doc.job_id);
  return doc;
}

async function stream(api, id) {
  const begin = now();
  const response = await api.request('/jobs/' + id + '/events', { signal: AbortSignal.timeout(25_000) });
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  async function next(event, status) {
    for (;;) {
      const end = pending.indexOf('\n\n');
      if (end === -1) {
        const { value, done } = await reader.read();
        assert.ok(!done, 'Unexpected SSE EOF');
        pending = (pending + value).replaceAll('\r\n', '\n');
        continue;
      }
      const frame = pending.slice(0, end);
      pending = pending.slice(end + 2);
      if (frame.startsWith(':')) continue;
      assert.equal(frame.match(/^event: (.+)$/m)?.[1], event);
      const item = JSON.parse(frame.match(/^data: (.+)$/m)[1]);
      assert.equal(item.id, id);
      assert.equal(item.status, status);
      return item.event_cursor;
    }
  }
  const cursor = await next('job', 'queued');
  return { first_ms: now() - begin, async complete(start) {
    const final = await next('job', 'cancelled');
    if (cursor) assert.ok(final && final !== cursor);
    await next('complete', 'cancelled');
    await reader.cancel();
    return now() - start;
  } };
}
async function cancellation(api, count) {
  const first = [], cancel = [], complete = [];
  for (let i = 0; i < count; ++i) {
    const { job_id } = await multipart(api, article('cancel-' + i, 1));
    const watchers = await Promise.all(Array.from({ length: 4 }, () => stream(api, job_id)));
    first.push(...watchers.map(w => w.first_ms));
    await delay(200);
    const begin = now();
    assert.equal((await api.post('/jobs/' + job_id + '/cancel')).status, 'cancelled');
    cancel.push(now() - begin);
    complete.push(...await Promise.all(watchers.map(w => w.complete(begin))));
  }
  return { first_ms: distribution(first), cancel_ms: distribution(cancel), terminal_ms: distribution(complete) };
}

async function put(api, path, index, bytes) {
  const hash = sha(bytes);
  const begin = now();
  const result = await (await api.request(path + '/chunks/' + index, { method: 'PUT', raw: bytes, extra: {
    'content-type': 'application/octet-stream', 'x-chunk-sha256': hash,
  } })).json();
  assert.ok(result.received_chunks.includes(index));
  return now() - begin;
}
async function publish(api, path) {
  const requested = await api.post(path + '/complete');
  const receipt = requested.status === 'completed' ? requested : await waitFor(async () => {
    const status = await api.get(path);
    assert.ok(['assembling', 'completed'].includes(status.status), status.error?.code);
    if (status.status === 'completed') return status;
  });
  assert.ok(receipt.result.id && receipt.result.revision_id && receipt.result.job_id);
  return receipt.result;
}
async function transfer(api, start, stop, db, chunks) {
  // The original main did not accept CSV uploads. Use the exact same
  // Markdown bytes on all three releases and make chunk order observable.
  const chunkBytes = 8 * 1024 ** 2;
  const buffer = Buffer.alloc(chunkBytes, 'Flow channel reading 273.15 K.\n\n');
  function chunk(index) {
    buffer.write('# Channel ' + String(index).padStart(3, '0') + '\n');
    return buffer;
  }
  const expected = createHash('sha256');
  for (let i = 0; i < chunks; i++) expected.update(chunk(i));
  const hash = expected.digest('hex'), bytes = chunks * chunkBytes;
  const session = await api.post('/uploads', { filename: 'capture.md', byte_size: bytes, sha256: hash }, randomUUID());
  assert.equal(session.chunk_bytes, chunkBytes);
  assert.equal(session.total_chunks, chunks);
  const path = '/uploads/' + session.id;
  const put_ms = [];
  for (let i = 0; i < chunks / 2; i++) put_ms.push(await put(api, path, i, chunk(i)));
  await stop();
  const resumed = await start(false);
  api = resumed.api;
  assert.deepEqual((await api.get(path)).received_chunks, Array.from({ length: chunks / 2 }, (_, i) => i));
  for (let i = chunks / 2; i < chunks; i++) put_ms.push(await put(api, path, i, chunk(i)));
  const begin = now();
  const doc = await publish(api, path);
  const publish_ms = now() - begin;
  const { rows: [row] } = await db.query('SELECT hash,storage_path FROM document_revisions WHERE id=$1 AND document_id=$2',
    [doc.revision_id, doc.id]);
  assert.equal(row.hash, hash);
  const actual = createHash('sha256');
  for await (const part of createReadStream(row.storage_path)) actual.update(part);
  assert.equal(actual.digest('hex'), hash);
  // Stop at the immutable receipt. Parsing and indexing have a separate workload.
  assert.equal((await api.post('/jobs/' + doc.job_id + '/cancel')).status, 'cancelled');
  return { bytes, sha256: hash, put_ms, restart_ms: resumed.ready_ms, publish_ms };
}

async function indexed(db, ids, interval = 30) {
  await waitFor(async () => {
    const { rows } = await db.query('SELECT status,error_code FROM research_jobs WHERE revision_id=ANY($1::uuid[])', [ids]);
    for (const row of rows) assert.ok(['queued', 'running', 'succeeded'].includes(row.status), row.error_code);
    return rows.length === ids.length * 3 && rows.every(row => row.status === 'succeeded');
  }, 90_000, interval);
}
async function verify(db, { id, revision_id }, item, textProcessor = 'legacy') {
  const { rows: [row] } = await db.query('SELECT r.hash,r.storage_path,x.fingerprint,x.block_count,x.parser_version ' +
    'FROM document_revisions r JOIN document_indexes x ON x.revision_id=r.id JOIN documents d ON d.current_revision_id=r.id ' +
    'WHERE d.id=$1 AND r.document_id=d.id AND r.id=$2', [id, revision_id]);
  assert.equal(row.hash, sha(item.bytes));
  assert.equal(sha(await readFile(row.storage_path)), row.hash);
  assert.equal(row.parser_version, 'vibe-native-1');
  assert.equal(row.block_count, item.rows.length);
  const { rows: blocks } = await db.query('SELECT b.id,b.text,b.ordinal,b.content_hash,b.heading,b.locator FROM source_blocks b ' +
    'JOIN source_lexical_indexes l ON l.block_id=b.id AND l.content_hash=b.content_hash ' +
    'WHERE b.document_id=$1 AND b.revision_id=$2 ORDER BY ordinal', [id, revision_id]);
  let offset = 0;
  const expected = item.rows.map((text, ordinal) => {
    const hex = sha(revision_id + ':' + ordinal + ':' + text);
    const block = [hex.slice(0, 8), hex.slice(8, 12), '5' + hex.slice(13, 16), 'a' + hex.slice(17, 20), hex.slice(20, 32)].join('-');
    const locator = { type: 'markdown', path: item.filename, start: offset, end: offset + text.length,
      start_line: 2 * ordinal + 1, end_line: 2 * ordinal + 1, quote: text, revision_id };
    offset += text.length + 2;
    assert.deepEqual(blocks[ordinal], { id: block, text, ordinal, content_hash: sha(text), heading: item.filename, locator });
    return { text, heading: item.filename, locator };
  });
  assert.equal(blocks.length, expected.length);
  assert.equal(row.fingerprint, sha(JSON.stringify(expected)));
  const enrichments = await db.query('SELECT target FROM document_enrichments WHERE revision_id=$1 ' +
    'AND source_fingerprint=$2 AND block_count=$3 ORDER BY target', [revision_id, row.fingerprint, blocks.length]);
  assert.deepEqual(enrichments.rows.map(e => e.target), ['lexical', 'structure']);
  const { rows: jobs } = await db.query("SELECT coalesce(payload->>'target',kind) target,processing_plan FROM research_jobs " +
    'WHERE revision_id=$1 AND document_id=$2 ORDER BY target', [revision_id, id]);
  assert.deepEqual(jobs.map(job => job.target), ['lexical', 'parse', 'structure']);
  for (const job of jobs) assert.deepEqual(job.processing_plan, { protocol: 1, engine: 'vibe-processing-1', legacy: 'vibe-native-1',
    processors: { text: textProcessor, structure: 'legacy', file: 'legacy', epub: 'legacy', pdf_text: 'legacy' } });
  return row.fingerprint;
}

async function readers(api, doc, rounds, offset = 0, paceMs = 0) {
  const records = { repeat_search: [], varied_search: [], blocks: [], position: [] };
  const base = '/documents/' + doc.id;
  const search = async query => {
    const { items } = await api.get('/search?mode=fulltext&limit=10&q=' + encodeURIComponent(query));
    assert.ok(items.length && items.every(hit => hit.revision_id === doc.revision_id && hit.text.includes(query)));
  };
  const measure = async (key, work) => {
    const begin = now();
    await work();
    records[key].push(now() - begin);
  };
  const begin = now();
  for (let i = 0; i < rounds; ++i) {
    const tick = now();
    await Promise.all([
      measure('repeat_search', () => search('anchor')),
      measure('varied_search', () => search('anchor needle' + String((offset + i) % 50).padStart(3, '0'))),
      measure('blocks', async () => {
        const page = await api.get(base + '/blocks?limit=30');
        assert.equal(page.revision_id, doc.revision_id);
        assert.equal(page.items.length, 30);
      }),
      measure('position', async () => {
        const saved = await api.get(base + '/position');
        assert.equal(saved.revision_id, doc.revision_id);
        assert.equal(saved.progress, .5);
      }),
    ]);
    if (paceMs) await delay(Math.max(0, tick + paceMs - now()));
  }
  const elapsed_ms = now() - begin;
  return { elapsed_ms, requests_s: 4000 * rounds / elapsed_ms,
    ...Object.fromEntries(Object.entries(records).map(([name, rows]) => [name + '_ms', distribution(rows)])) };
}

async function importAndRead(api, db, reader, files, rounds) {
  const input = Array.from({ length: files }, (_, i) => article('batch' + String(i).padStart(2, '0'), 16));
  const body = { items: input.map(item => ({ filename: item.filename, byte_size: item.bytes.length })) };
  const key = randomUUID();
  const begin = now();
  const batch = await api.post('/import-batches', body, key);
  const manifest_ms = now() - begin;
  assert.equal((await api.post('/import-batches', body, key)).id, batch.id);
  assert.equal(batch.items.length, input.length);
  const receipts = [], upload = [];
  let next = 0;
  async function lane() {
    while (next < input.length) {
      const i = next++, item = input[i];
      const start = now();
      assert.equal(batch.items[i].filename, item.filename);
      const session = await api.post('/uploads', { ...body.items[i], sha256: sha(item.bytes), import_item_id: batch.items[i].id },
        randomUUID());
      assert.equal(session.total_chunks, 1);
      const path = '/uploads/' + session.id;
      await put(api, path, 0, item.bytes);
      receipts[i] = await publish(api, path);
      upload.push(now() - start);
    }
  }
  const load = async () => {
    await Promise.all([lane(), lane()]);
    const uploaded_ms = now() - begin;
    const revisions = receipts.map(doc => doc.revision_id);
    await indexed(db, revisions);
    return { revisions, uploaded_ms, indexed_ms: now() - begin };
  };
  const [timing, concurrent] = await Promise.all([load(), readers(api, reader, rounds, 1)]);
  const { rows } = await db.query("SELECT coalesce(j.payload->>'target',j.kind) target,a.status," +
    'extract(epoch FROM a.started_at-j.created_at)::float8*1000 wait_ms,' +
    'extract(epoch FROM a.finished_at-a.started_at)::float8*1000 run_ms,' +
    'a.started_at<lag(a.finished_at) OVER (ORDER BY a.started_at) overlap ' +
    'FROM research_job_attempts a JOIN research_jobs j ON j.id=a.job_id WHERE j.revision_id=ANY($1::uuid[])', [timing.revisions]);
  assert.equal(rows.length, 3 * files);
  assert.ok(rows.every(row => row.status === 'succeeded' && !row.overlap));
  const summary = await api.get('/import-batches/' + batch.id);
  assert.equal(new Set(timing.revisions).size, files);
  assert.equal(summary.items.length, files);
  for (const [i, item] of summary.items.entries()) {
    assert.ok(item.saved && item.stage === 'ready');
    assert.equal(item.document_id, receipts[i].id);
    assert.equal(item.revision_id, receipts[i].revision_id);
    await verify(db, receipts[i], input[i]);
  }
  const tasks = {};
  for (const kind of ['parse', 'structure', 'lexical']) {
    const attempts = rows.filter(row => row.target === kind);
    assert.equal(attempts.length, files);
    tasks[kind] = { wait_ms: distribution(attempts.map(a => a.wait_ms)), run_ms: distribution(attempts.map(a => a.run_ms)) };
  }
  return { files, bytes: input.reduce((sum, item) => sum + item.bytes.length, 0), blocks: files * 16, jobs: rows.length,
    manifest_ms, upload_ms: distribution(upload), uploaded_ms: timing.uploaded_ms, indexed_ms: timing.indexed_ms,
    jobs_s: 1000 * rows.length / timing.indexed_ms, tasks, concurrent };
}

async function probeDatabase(db, doc, rounds) {
  const times = [];
  for (let i = 0; i < rounds; i++) {
    const start = now();
    const page = await db.query('SELECT id,ordinal,text,locator FROM source_blocks ' +
      'WHERE revision_id=$1 AND ordinal>=$2 ORDER BY ordinal LIMIT 20', [doc.revision_id, i % 24]);
    times.push(now() - start);
    assert.equal(page.rowCount, 20);
    assert.equal(page.rows[0].ordinal, i % 24);
    assert.ok(page.rows.every(row => row.locator.revision_id === doc.revision_id));
  }
  return distribution(times);
}

async function recovery(api, db, start, stop, reader, observe) {
  const input = article('recovery', 8);
  let doc;
  // Wait for actual publication to block. The worker owns a real, unexpired
  // lease. Kill the process without changing its clock or writing job state.
  await db.query('BEGIN');
  try {
    await db.query('LOCK TABLE source_blocks IN SHARE MODE');
    doc = await multipart(api, input);
    await waitFor(async () => (await db.query("SELECT id FROM research_jobs WHERE id=$1 AND status='running' " +
      "AND attempts=1 AND lease_until>clock_timestamp() AND EXISTS (SELECT 1 FROM pg_locks " +
      "WHERE relation='source_blocks'::regclass AND mode='RowExclusiveLock' AND NOT granted)", [doc.job_id])).rowCount, 25_000);
    await stop(true);
  } finally { await db.query('ROLLBACK'); }
  const { rows: [interrupted] } = await db.query("SELECT processing_plan, " +
    "extract(epoch FROM lease_until-clock_timestamp())::float8*1000 remaining_ms FROM research_jobs " +
    "WHERE id=$1 AND status='running' AND NOT EXISTS (SELECT 1 FROM document_indexes WHERE revision_id=$2)",
  [doc.job_id, doc.revision_id]);
  assert.ok(interrupted.remaining_ms > 0);
  assert.equal(interrupted.processing_plan.processors.text, 'legacy');
  const begin = now();
  const resumed = await start(true, true);
  api = resumed.api;
  const newer = article('newplan', 8);
  const next = await multipart(api, newer);
  const [recovered_ms, new_task_ms] = await observe('lease_wait', () =>
    Promise.all([doc, next].map(async target => {
      await indexed(db, [target.revision_id], 250);
      return now() - begin;
    })));
  await verify(db, next, newer, 'rust');
  const fingerprint = await verify(db, doc, input);
  const { rows: [proof] } = await db.query("SELECT a.lease_owner<>b.lease_owner AS new_lease," +
    "extract(epoch FROM b.started_at-a.started_at)::float8*1000 retry_ms FROM research_job_attempts a " +
    "JOIN research_job_attempts b ON b.job_id=a.job_id WHERE a.job_id=$1 AND a.attempt=1 AND b.attempt=2 " +
    "AND a.status='lease_expired' AND b.status='succeeded'", [doc.job_id]);
  assert.ok(proof.new_lease && proof.retry_ms >= 59_000);
  // Compare literal persisted IDs on the same revision, without normalizing UUIDs.
  const snapshot = async () => (await db.query('SELECT b.id,b.text,b.content_hash,b.heading,b.ordinal,b.locator,' +
    'b.document_id,b.revision_id,b.parser_version,x.fingerprint FROM source_blocks b ' +
    'JOIN document_indexes x ON x.revision_id=b.revision_id WHERE b.revision_id=$1 ORDER BY b.ordinal', [doc.revision_id])).rows;
  const before = await snapshot();
  const reparse = await api.post('/jobs', { kind: 'parse', document_id: doc.id, revision_id: doc.revision_id }, randomUUID());
  assert.notEqual(reparse.id, doc.job_id);
  const repeated = await waitFor(async () => {
    const job = await api.get('/jobs/' + reparse.id);
    assert.ok(['queued', 'running', 'succeeded'].includes(job.status), job.error_code);
    if (job.status === 'succeeded') return job;
  });
  assert.equal(repeated.result.fingerprint, fingerprint);
  const { rows: [plan] } = await db.query('SELECT processing_plan FROM research_jobs WHERE id=$1 AND revision_id=$2',
    [reparse.id, doc.revision_id]);
  assert.equal(plan.processing_plan.processors.text, 'rust');
  assert.deepEqual(await snapshot(), before);
  await readers(api, reader, 1);
  return { restart_ms: resumed.ready_ms, remaining_ms: interrupted.remaining_ms, recovered_ms, new_task_ms,
    repeated_blocks: before.length, ...proof };
}

export async function workload({ start, stop, observe, db, token, report }) {
  const { smoke, sustain_seconds } = report.controls;
  const bootstrap = await start(false);
  report.bootstrap_ms = bootstrap.ready_ms;
  report.migrations = (await db.query('SELECT count(*)::int n FROM schema_migrations')).rows[0].n;
  const workspace = randomUUID(), user = randomUUID();
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Performance')", [workspace]);
  await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Owner','owner')", [user, workspace]);
  await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '2 hours')",
    [randomUUID(), user, sha(token)]);
  report.events = await observe('events', () => cancellation(bootstrap.api, smoke ? 1 : 4));
  report.transfer = await transfer(bootstrap.api, start, stop, db, smoke ? 2 : 16);
  await stop();
  const startups = [];
  let api;
  for (let i = 0; i < (smoke ? 1 : 4); i++) {
    if (i) await stop();
    const service = await start(true);
    startups.push(service.ready_ms);
    api = service.api;
  }
  report.worker_ready_ms = distribution(startups);
  await observe('idle', () => delay(smoke ? 500 : 5000));
  const input = article('anchor', 50);
  const doc = await multipart(api, input);
  await indexed(db, [doc.revision_id]);
  const fingerprint = await verify(db, doc, input);
  const saved = await (await api.request('/documents/' + doc.id + '/position', { method: 'PUT', data: {
    revision_id: doc.revision_id, version: 0, operation_id: randomUUID(), progress: .5,
    locator: { type: 'markdown', start_line: 3, revision_id: doc.revision_id },
  } })).json();
  assert.equal(saved.version, 1);
  await readers(api, doc, 1);
  const rounds = smoke ? 2 : 24;
  report.batch = await observe('batch_and_reads', () => importAndRead(api, db, doc, smoke ? 2 : 12, rounds));
  report.reads = await observe('reads', () => readers(api, doc, report.controls.read_rounds ?? rounds, 1 + rounds));
  report.sql_page_ms = await probeDatabase(db, doc, smoke ? 4 : 80);
  if (sustain_seconds) report.sustained = await observe('sustained', () => readers(api, doc, sustain_seconds, 0, 1000));
  if (report.controls.recovery) report.recovery = await recovery(api, db, start, stop, doc, observe);
  assert.equal(await verify(db, doc, input), fingerprint);
}
