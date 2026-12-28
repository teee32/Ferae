// Optional application-level acceptance for test-large-upload.mjs. The caller
// owns a disposable, freshly migrated schema and verifies the synthetic input.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const affinity = async () => (await readFile('/proc/self/status', 'utf8')).match(/^Cpus_allowed_list:\s*(.*)$/mu)?.[1];
const elapsed = start => Math.round(performance.now() - start);
const sequence = (length, first = 1) => Array.from({ length }, (_, index) => first + index);

// An independent loopback process gets neither the app environment nor its
// database/session credentials. Poppler runs under the service's own prlimit.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  assert.ok(process.argv[2] === '--sidecar' && process.send, 'Use scripts/test-large-upload.mjs <large.pdf> --index');
  const { createPdfServer } = await import('../deploy/pdf/service.mjs');
  const [{ token, dataDir }] = await once(process, 'message');
  const server = await createPdfServer({ token, dataDir, maxSources: 1 });
  const requests = { uploads: 0, pages: [], preview_text: [], preview_images: [] };
  server.on('request', req => {
    if (req.method === 'POST' && req.url === '/sources') requests.uploads++;
    const match = /\/pages\/(\d+)\/(text|image)(\?priority=preview)?$/u.exec(req.url);
    if (match) {
      const group = !match[3] ? requests.pages : match[2] === 'text' ? requests.preview_text : requests.preview_images;
      group.push(Number(match[1]));
    }
  });
  process.once('disconnect', () => { void server.stop(); });
  process.on('message', () => process.send({ ...requests, ...server.pdfState() }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  process.send({ port: server.address().port, affinity: await affinity() });
}

export async function startSidecar(dataDir) {
  const service = fork(new URL(import.meta.url), ['--sidecar'], {
    env: { PATH: '/usr/bin:/bin' }, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const closed = once(service, 'exit');
  const ask = async data => {
    assert.ok(service.connected, 'PDF service exited early');
    const reply = once(service, 'message', { signal: AbortSignal.timeout(30_000) });
    service.send(data);
    return (await reply)[0];
  };
  const stop = async () => {
    if (service.connected) service.disconnect();
    const [code] = await closed;
    assert.equal(code, 0, 'PDF service did not shut down cleanly');
  };
  try {
    const token = randomBytes(32).toString('base64url');
    const ready = await ask({ token, dataDir });
    assert.equal(ready.affinity, await affinity());
    process.env.PDF_SERVICE_URL = 'http://127.0.0.1:' + ready.port;
    process.env.PDF_SERVICE_TOKEN = token;
    return { stats: () => ask('stats'), stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function until(label, read, done, timeout = 120_000) {
  const start = performance.now();
  while (elapsed(start) < timeout) {
    const row = await read();
    if (['failed', 'cancelled', 'waiting_authorization'].includes(row.status))
      throw new Error(label + ' ended with ' + row.status + ' (' + (row.error_code ?? 'unknown') + ')');
    if (done(row)) return row;
    await delay(25);
  }
  throw new Error(label + ' did not complete');
}

const expectedText = (page, pages) =>
  `Ferae large PDF page ${page} of ${pages} Blade cooling protects turbine materials. Source page ${page}.`;

// Fingerprint serialization has a fixed historical field order. PostgreSQL
// jsonb reorders keys, so reconstruct that order from the independent rows.
function validateStaging(staged, source, blockId) {
  const { pages, blocks } = staged;
  assert.deepEqual(pages.map(p => p.page), sequence(source.page_count));
  const parser = 'poppler-bbox-v1:' + source.engine_version;
  const index = createHash('sha256').update(parser);
  let ordinal = 0;
  for (const entry of pages) {
    assert.equal(entry.revision_id, source.target_revision_id);
    assert.equal(entry.source_hash, source.source_hash);
    assert.equal(entry.engine_version, source.engine_version);
    const pageBlocks = blocks.slice(ordinal, ordinal + entry.block_count);
    assert.equal(pageBlocks.map(b => b.text).join(' ').replace(/\s+/gu, ' '), expectedText(entry.page, source.page_count));
    const serialized = JSON.stringify(pageBlocks.map((block, pageOrdinal) => {
      const { text, heading, locator: { type, revision_id, page, rects, quote } } = block;
      assert.equal(page, entry.page);
      assert.equal(block.page, page);
      assert.equal(block.page_ordinal, pageOrdinal);
      assert.equal(revision_id, source.source_revision_id);
      assert.equal(type, 'pdf');
      assert.equal(quote, text);
      assert.ok(rects.length && rects.every(r => r.length === 4 && r.every(n => n >= 0 && n <= 1)));
      assert.equal(block.ordinal, ordinal);
      assert.equal(block.id, blockId(revision_id, ordinal++, text));
      assert.equal(block.content_hash, hash(text));
      return { text, heading, locator: { type, revision_id, page, rects, quote } };
    }));
    assert.equal(entry.text_bytes, Buffer.byteLength(serialized));
    assert.equal(entry.fingerprint, hash(serialized));
    index.update(entry.fingerprint);
  }
  assert.equal(ordinal, blocks.length);
  return { parser_version: parser, block_count: blocks.length, fingerprint: index.digest('hex'), warnings: [] };
}

async function readBack({ api, origin, headers, document, revision, pages, blocks }) {
  const base = '/documents/' + document;
  const pin = '?revision_id=' + revision;
  const pdf = await api(base + '/pdf' + pin);
  assert.equal(pdf.mode, 'paged');
  assert.equal(pdf.status, 'ready');
  assert.equal(pdf.page_count, pages);
  assert.equal(pdf.revision_id, revision);
  const evidence = [];
  for (const page of [1, pages]) {
    const started = performance.now();
    const route = base + '/pdf/pages/' + page;
    await api(route + '/prepare' + pin, 'POST');
    const state = await until('render page ' + page, () => api(route + pin), p => p.status === 'ready');
    assert.equal(state.revision_id, revision);
    assert.equal(state.page, page);
    const products = {};
    for (const kind of ['text', 'image']) {
      const path = '/api/v1' + route + '/' + kind + pin;
      assert.equal(state[kind + '_url'], path);
      const denied = await fetch(origin + path, { redirect: 'error' });
      assert.equal(denied.status, 401);
      await denied.body.cancel();
      const response = await fetch(origin + path, { headers, redirect: 'error' });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      if (kind === 'image') assert.equal(response.headers.get('content-type'), 'image/jpeg');
      products[kind] = Buffer.from(await response.arrayBuffer());
    }
    const { text, image } = products;
    assert.equal(image.readUInt16BE(0), 0xffd8);
    assert.equal(image.readUInt16BE(image.length - 2), 0xffd9);
    const layer = JSON.parse(text.toString('utf8'));
    assert.equal(layer.page, page);
    assert.equal(layer.revision_id, revision);
    assert.equal(layer.text.replace(/\s+/gu, ' '), expectedText(page, pages));
    const onPage = blocks.filter(b => b.locator.page === page);
    assert.deepEqual(layer.words.map(w => w.rect), onPage.flatMap(b => b.locator.rects));
    const query = new URLSearchParams({ q: 'Source page ' + page + '.', mode: 'fulltext', document_id: document });
    const hits = await api('/search?' + query);
    const hit = hits.items.find(h => h.locator.page === page);
    assert.ok(hit && hit.source === 'document');
    assert.equal(hit.document_id, document);
    assert.equal(hit.revision_id, revision);
    assert.equal(hit.source_block_id, hit.id);
    const back = await api(base + '/blocks' + pin + '&block_id=' + hit.source_block_id);
    const block = onPage.find(b => b.id === hit.id);
    assert.ok(block);
    assert.deepEqual(back.items, [block]);
    assert.deepEqual(hit.locator, block.locator);
    assert.equal(hit.text, block.text);
    assert.equal(hit.content_hash, block.content_hash);
    evidence.push({ page, words: layer.words.length, text_sha256: hash(text), jpeg_bytes: image.length,
      jpeg_sha256: hash(image), search_block_sha256: hash(block.id), block_ordinal: block.ordinal,
      locator_rectangles: block.locator.rects.length, private: true, elapsed_ms: elapsed(started) });
  }
  return evidence;
}

export async function verifyIndex({ db, api, origin, headers, sidecar, result, size, digest, pages, plan, hashFile }) {
  requireDisposableDatabase();
  assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
  assert.match((await db.query('SELECT current_schema() AS name')).rows[0].name, /^large_upload_[0-9a-f]{32}$/u);
  const { id: document, revision_id: revision, job_id: first } = result;
  const { startResearchWorker } = await import('../server/research/worker.js');
  const { blockId } = await import('../server/research/text.js');
  const { workerExecutable } = await import('../server/processing/config.js');
  const { transportDiagnostics } = await import('../server/processing/diagnostics.js');
  const processorHash = await hashFile(workerExecutable());
  const blocksUrl = '/documents/' + document + '/blocks?revision_id=' + revision;
  const job = async id => (await db.query(`SELECT j.status,j.error_code,j.attempts,j.result,j.processing_plan,j.pdf_processing_source,
      j.lease_owner IS NULL AND j.lease_until IS NULL AS released,
      (SELECT count(*)::int FROM pdf_index_pages p WHERE p.job_id=j.id) AS staged
    FROM research_jobs j WHERE j.id=$1 AND j.kind='parse' AND j.document_id=$2 AND j.revision_id=$3`,
  [id, document, revision])).rows[0];
  const attempts = async id => (await db.query(`SELECT status FROM research_job_attempts
    WHERE job_id=$1 AND finished_at IS NOT NULL ORDER BY attempt`, [id])).rows.map(r => r.status);
  const underWorker = async action => {
    const stop = await startResearchWorker();
    try { return await action(); } finally { await stop(); }
  };
  const start = performance.now();
  assert.deepEqual((await job(first)).processing_plan, plan);
  assert.equal(plan.processors.pdf_text, 'legacy');
  await underWorker(() => until('partial index', () => job(first), j => j.staged >= Math.floor(pages / 4), 900_000));
  const stoppedMs = elapsed(start);
  const paused = await job(first);
  assert.equal(paused.status, 'queued');
  assert.equal(paused.released, true);
  assert.ok(paused.staged > 0 && paused.staged < pages);
  assert.deepEqual(await attempts(first), ['interrupted']);
  const source = paused.pdf_processing_source;
  assert.deepEqual(source, { version: 1, source_revision_id: revision, target_revision_id: revision,
    source_hash: digest, engine_version: source.engine_version, page_count: pages });
  const partial = await api(blocksUrl);
  assert.deepEqual(partial.items, []);
  assert.equal(partial.index, undefined);
  assert.deepEqual((await api('/search?q=turbine&mode=fulltext&document_id=' + document)).items, []);
  const cached = await sidecar.stats();
  assert.equal(cached.uploads, 1);
  assert.equal(cached.sources, 1);
  assert.equal(cached.reserved_bytes, size);
  assert.deepEqual(cached.pages.slice(0, paused.staged), sequence(paused.staged));
  const interruption = { staged_pages: paused.staged, batch_page_requests: cached.pages.length,
    cold_start_to_stop_ms: stoppedMs, visible_blocks: 0, search_hits: 0, lease_released: true };
  console.log(JSON.stringify({ stage: 'worker_stopped', ...interruption }));

  const runs = [];
  let reference;
  // Equal fingerprints intentionally preserve the old public blocks. Hold
  // only the final index write, briefly, to inspect the full *new* staging
  // rows on each pass. Never modify those rows or simulate worker progress.
  async function measure(mode, resume = false) {
    process.env.FERAE_PDF_TEXT_PROCESSOR = resume ? 'rust' : mode;
    const id = resume ? first : (await api('/jobs', 'POST',
      JSON.stringify({ kind: 'parse', document_id: document, revision_id: revision }),
      { 'idempotency-key': randomUUID() })).id;
    const queued = await job(id);
    assert.equal(queued.status, 'queued');
    assert.deepEqual(queued.processing_plan.processors, { ...plan.processors, pdf_text: mode });
    if (resume) assert.deepEqual(queued.processing_plan, plan);
    else assert.equal(queued.staged, 0);
    const before = await sidecar.stats();
    const native = {};
    const record = ({ operation, phase }) => {
      if (phase === 'ipc' && operation.startsWith('pdf_')) native[operation] = (native[operation] ?? 0) + 1;
    };
    let staged, finalWait, snapshotMs;
    const started = performance.now();
    transportDiagnostics.subscribe(record);
    let completed;
    try {
      completed = await underWorker(async () => {
        const gate = await db.connect();
        try {
          await gate.query('BEGIN');
          await gate.query('LOCK TABLE document_indexes IN SHARE MODE');
          await until('complete staging', async () => {
            const current = await job(id);
            if (current.staged !== pages) return current;
            const waiting = await gate.query(`SELECT 1 FROM pg_locks WHERE NOT granted
              AND relation='document_indexes'::regclass AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`);
            return { ...current, waiting: waiting.rowCount };
          }, row => row.waiting, 900_000);
          finalWait = elapsed(started);
          const snapshot = performance.now();
          staged = {
            pages: (await gate.query(`SELECT page,revision_id,source_hash,engine_version,block_count,text_bytes,fingerprint
              FROM pdf_index_pages WHERE job_id=$1 ORDER BY page`, [id])).rows,
            blocks: (await gate.query(`SELECT page,page_ordinal,id,ordinal,text,normalized_text,tokenized_text,heading,locator,content_hash
              FROM pdf_index_blocks WHERE job_id=$1 ORDER BY ordinal`, [id])).rows,
          };
          snapshotMs = elapsed(snapshot);
        } finally {
          try { await gate.query('ROLLBACK'); } finally { gate.release(); }
        }
        return until('index publication', () => job(id), row => row.status === 'succeeded');
      });
    } finally { transportDiagnostics.unsubscribe(record); }
    const wall = elapsed(started);
    const after = await sidecar.stats();
    assert.equal(after.uploads, 1);
    assert.deepEqual(after.pages.slice(before.pages.length), sequence(pages - queued.staged, queued.staged + 1));
    if (mode === 'rust') {
      assert.equal(native.pdf_page, pages);
      assert.equal((native.pdf_block_indices_v1 ?? 0) + (native.pdf_blocks ?? 0), pages);
    } else assert.deepEqual(native, {});
    assert.equal(completed.released, true);
    assert.equal(completed.staged, 0);
    assert.equal(completed.attempts, resume ? 2 : 1);
    assert.deepEqual(completed.processing_plan, queued.processing_plan);
    assert.deepEqual(completed.pdf_processing_source, source);
    const history = await attempts(id);
    assert.deepEqual(history, resume ? ['interrupted', 'succeeded'] : ['succeeded']);
    const index = validateStaging(staged, source, blockId);
    assert.deepEqual(completed.result, { fingerprint: index.fingerprint, block_count: index.block_count });
    assert.equal((await db.query(`SELECT 1 FROM document_index_publishers p JOIN document_revisions r ON r.id=p.revision_id
      WHERE p.revision_id=$1 AND publish_job_id=$2 AND source_fingerprint=$3 AND r.hash=$4 AND r.parse_status='ready'`,
    [revision, id, index.fingerprint, digest])).rowCount, 1);
    const visible = await api(blocksUrl + '&limit=2000');
    assert.deepEqual(visible.index, index);
    assert.equal(visible.revision_id, revision);
    assert.equal(visible.has_more, false);
    assert.equal(visible.items.length, staged.blocks.length);
    staged.blocks.forEach(({ id, ordinal, text, heading, locator, content_hash }, i) =>
      assert.deepEqual(visible.items[i], { id, document_id: document, revision_id: revision, ordinal, text, heading, locator, content_hash }));
    if (reference) {
      assert.equal(staged.blocks.length, reference.blocks.length);
      staged.pages.forEach((row, i) => assert.deepEqual(row, reference.pages[i]));
      staged.blocks.forEach((row, i) => assert.deepEqual(row, reference.blocks[i]));
    } else reference = staged;
    const sample = { processor: mode, attempts: history, resumed_pages: queued.staged,
      batch_pages_fetched: after.pages.length - before.pages.length, native_ipc: native,
      worker_ms: wall, to_publication_gate_ms: finalWait, staging_read_ms: snapshotMs,
      page_rows_sha256: hash(JSON.stringify(staged.pages)), block_rows_sha256: hash(JSON.stringify(staged.blocks)),
      public_rows_sha256: hash(JSON.stringify(visible.items)), ...index };
    runs.push(sample);
    console.log(JSON.stringify({ stage: 'published', ...sample }));
    return visible.items;
  }

  await measure('legacy', true);
  await measure('rust');
  const blocks = await measure('legacy');
  const reading = await readBack({ api, origin, headers, document, revision, pages, blocks });
  const final = await sidecar.stats();
  assert.equal(final.uploads, 1);
  assert.deepEqual(final.preview_text, [1, pages]);
  assert.deepEqual(final.preview_images, [1, pages]);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM document_revisions')).rows[0].n, 1);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM research_jobs WHERE kind='parse'")).rows[0].n, 3);
  assert.equal(await hashFile(workerExecutable()), processorHash);
  return { pages, engine: source.engine_version, processor_binary_sha256: processorHash,
    sidecar_source_sha256: await hashFile(new URL('../deploy/pdf/service.mjs', import.meta.url)),
    node: process.version, affinity: await affinity(), batch_slots: 1, enrichment: false, uploads_to_sidecar: final.uploads,
    interruption, runs, all_staged_and_public_blocks_equal: true, reading,
    parent_high_water_kib: process.resourceUsage().maxRSS, elapsed_ms: elapsed(start) };
}
