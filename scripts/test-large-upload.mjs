#!/usr/bin/env node
// Explicit disposable-database acceptance harness, never a product auth endpoint.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import pg from 'pg';
import { requireDisposableDatabase } from '../tests/v2/disposable-database.mjs';

// Optional --index runs the real paged parser on a known synthetic file.
// --index --smoke generates its own smaller fixture above the 256 MiB cutoff.
const args = process.argv.slice(2);
const indexPdf = args.includes('--index');
const smoke = indexPdf && args.includes('--smoke');
const [input, ...other] = args.filter(arg => arg !== '--index' && arg !== '--smoke');
if (process.env.VIBE_INTEGRATION_TESTS !== '1' || !process.env.DATABASE_URL || other.length ||
  (smoke ? input : !input || args.includes('--smoke'))) {
  throw new Error('Use VIBE_INTEGRATION_TESTS=1, a disposable DATABASE_URL and <large.pdf> [--index] or --index --smoke');
}
requireDisposableDatabase();
let fixture = smoke ? undefined : resolve(input);
const size = smoke ? 264 * 1024 ** 2 : (await stat(fixture)).size;
if (!smoke) assert.equal(size, 2 * 1024 ** 3, 'This acceptance harness requires an exactly 2 GiB PDF');
const hashFile = async path => {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
};
let digest = smoke ? undefined : await hashFile(fixture);
let sample;
if (indexPdf) {
  // Only use trusted test-large-pdf.mjs output here. The local test process
  // has resource limits but is not a sandbox for untrusted PDFs.
  if (!smoke) {
    sample = JSON.parse(await readFile(fixture + '.json', 'utf8'));
    assert.equal(sample.bytes, size);
    assert.equal(sample.sha256, digest, 'The PDF does not match its synthetic fixture manifest');
    assert.equal(sample.pages, 256);
    assert.ok(Number.isSafeInteger(sample.image_bytes) && sample.image_bytes > 0.99 * size && sample.image_bytes < size);
    const stream = await open(fixture, 'r');
    try {
      const head = Buffer.alloc(8192);
      await stream.read(head);
      assert.ok(head.includes('Ferae large PDF page 1 of 256') && head.includes('Blade cooling protects turbine materials.'));
    } finally { await stream.close(); }
  }
  process.env.FERAE_PDF_TEXT_PROCESSOR = 'legacy';
  process.env.FERAE_BATCH_SLOTS = '1';
  process.env.INDEX_ENRICHMENT_ENABLED = 'false';
  delete process.env.PDF_SERVICE_TOKEN_FILE;
  delete process.env.PDF_SERVICE_URL;
  delete process.env.PDF_SERVICE_TOKEN;
}
// Register each resource immediately, including failures during setup.
const cleanup = new AsyncDisposableStack();
try {
  const schema = `large_upload_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL }); await admin.connect();
  cleanup.defer(() => admin.end());
  await admin.query('BEGIN'); await admin.query('SELECT pg_advisory_xact_lock(7631001)');
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query(`CREATE SCHEMA ${schema}`); await admin.query('COMMIT');
  cleanup.defer(() => admin.query(`DROP SCHEMA ${schema} CASCADE`));
  const url = new URL(process.env.DATABASE_URL); url.searchParams.set('options', `-csearch_path=${schema},public`);
  process.env.DATABASE_URL = url.href;
  const directory = await mkdtemp(join(tmpdir(), 'ferae-large-upload-')); process.env.DATA_DIR = directory;
  cleanup.defer(() => rm(directory, { recursive: true, force: true }));
  let app; let sidecar; let backendPort; let largestRequest = 0; let requests = 0;
  const proxy = createServer((req, res) => {
    if (!backendPort) { res.writeHead(503); res.end(); return; }
    const upstream = httpRequest({ hostname: '127.0.0.1', port: backendPort, method: req.method, path: req.url, headers: req.headers }, response => {
      res.writeHead(response.statusCode, response.headers); response.pipe(res);
    });
    let bytes = 0;
    req.on('data', chunk => {
      bytes += chunk.length; largestRequest = Math.max(largestRequest, bytes);
      if (bytes > 100_000_000) { upstream.destroy(); if (!res.headersSent) res.writeHead(413); res.end(); }
    });
    req.on('end', () => { requests++; });
    req.on('aborted', () => upstream.destroy());
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(upstream);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  cleanup.defer(() => new Promise(resolve => { proxy.close(resolve); proxy.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${proxy.address().port}`;
  process.env.PUBLIC_ORIGIN = origin;
  process.env.WEBAUTHN_RP_ID = '127.0.0.1';
  const { db, migrate, closeDb } = await import('../server/db.js');
  cleanup.defer(closeDb);
  const [{ createApp }, { hashToken }, { config }, { closeProcessingWorker }] = await Promise.all([
    import('../server/app.js'), import('../server/auth.js'), import('../server/config.js'), import('../server/processing/client.js'),
  ]);
  cleanup.defer(closeProcessingWorker);
  cleanup.defer(() => sidecar?.stop());
  cleanup.defer(() => { backendPort = undefined; proxy.closeAllConnections(); return app?.close(); });
  if (smoke) {
    const { createLargePdf } = await import('./test-large-pdf.mjs');
    fixture = join(directory, 'smoke.pdf');
    sample = await createLargePdf(fixture, size, 20261228);
    digest = sample.sha256;
  }
  await migrate();
  const workspace = randomUUID(); const user = randomUUID(); const token = randomBytes(32).toString('base64url');
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'2 GiB acceptance fixture')", [workspace]);
  await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Large upload test','owner')", [user, workspace]);
  await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '2 hours')", [randomUUID(), user, hashToken(token)]);
  const start = async () => { app = await createApp({ logger: false }); await app.listen({ host: '127.0.0.1', port: 0 }); backendPort = app.server.address().port; };
  await start();
  const headers = { cookie: `vibe_session=${token}`, origin: config.publicOrigin };
  const api = async (path, method = 'GET', body, extra = {}) => {
    const response = await fetch(`${origin}/api/v1${path}`, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}), ...extra }, body });
    const result = await response.json(); assert.ok(response.ok, `${response.status}: ${JSON.stringify(result)}`); return result;
  };
  const limits = await api('/uploads/capabilities');
  const created = await api('/uploads', 'POST', JSON.stringify({ filename: 'real-image-2gib.pdf', byte_size: size, sha256: digest }));
  assert.equal(created.total_chunks, smoke ? 33 : 256);
  const restartAfter = smoke ? 16 : 128;
  const plan = async () => (await db.query('SELECT processing_plan FROM upload_sessions WHERE id=$1', [created.id])).rows[0].processing_plan;
  const pinned = await plan();
  assert.equal(pinned.processors.file, process.env.FERAE_FILE_PROCESSOR ?? process.env.VIBE_FILE_PROCESSOR ?? 'legacy');
  const handle = await open(fixture, 'r');
  const started = performance.now();
  const send = async index => {
    const bytes = Buffer.alloc(Math.min(limits.chunk_bytes, size - index * limits.chunk_bytes));
    const read = await handle.read(bytes, 0, bytes.length, index * limits.chunk_bytes); assert.equal(read.bytesRead, bytes.length);
    return api(`/uploads/${created.id}/chunks/${index}`, 'PUT', bytes, { 'content-type': 'application/octet-stream', 'x-chunk-sha256': createHash('sha256').update(bytes).digest('hex') });
  };
  try {
    for (let index = 0; index < created.total_chunks; index += 2) {
      if (index === restartAfter) {
        await app.close(); await start();
        assert.deepEqual(await plan(), pinned);
        assert.equal((await api(`/uploads/${created.id}`)).received_chunks.length, restartAfter);
      }
      await Promise.all([send(index), ...(index + 1 < created.total_chunks ? [send(index + 1)] : [])]);
      if (index % 64 === 0) console.log(JSON.stringify({ stage: 'uploading', chunks: index + 2, total: created.total_chunks }));
    }
  } finally { await handle.close(); }
  const uploaded = performance.now();
  await api(`/uploads/${created.id}/complete`, 'POST');
  let complete;
  for (let attempt = 0; attempt < 300; attempt++) {
    complete = await api(`/uploads/${created.id}`);
    if (complete.status !== 'assembling') break;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  assert.equal(complete.status, 'completed', JSON.stringify(complete.error));
  assert.deepEqual((await api(`/uploads/${created.id}/complete`, 'POST')).result, complete.result);
  assert.deepEqual(await plan(), pinned);
  const assembled = performance.now();
  const download = await fetch(`${origin}/api/v1/documents/${complete.result.id}/file`, { headers });
  assert.equal(download.status, 200);
  const actualHash = createHash('sha256'); let downloaded = 0;
  for await (const bytes of download.body) { downloaded += bytes.length; actualHash.update(bytes); }
  assert.equal(downloaded, size); assert.equal(actualHash.digest('hex'), digest);
  assert.ok(largestRequest <= 8 * 1024 ** 2);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM document_revisions')).rows[0].count, 1);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM research_jobs')).rows[0].count, 1);
  const finished = performance.now();
  const report = {
    file_processor: pinned.processors.file, pinned_across_restart: true, assembly: pinned.assembly ?? 'configured',
    upload_ms: Math.round(uploaded - started), assembly_ms: Math.round(assembled - uploaded),
    download_ms: Math.round(finished - assembled), parent_high_water_kib: process.resourceUsage().maxRSS,
    bytes: size, sha256: digest, chunks: created.total_chunks, largest_request: largestRequest, requests, app_recreated_after_chunks: restartAfter, revisions: 1, parse_jobs: 1, download_verified: true, elapsed_ms: Math.round(finished - started) };
  if (indexPdf) {
    const { startSidecar, verifyIndex } = await import('./test-large-index.mjs');
    const { cleanupUploads } = await import('../server/uploads/store.js');
    // Release the assembly workspace before allocating another full PDF.
    for (let i = 0; i < 50; i++) {
      await cleanupUploads();
      if ((await db.query('SELECT 1 FROM upload_sessions WHERE id=$1 AND reserved_bytes=0', [created.id])).rowCount) break;
      assert.ok(i < 49, 'Upload staging space is still reserved');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    report.sample = { image_bytes: sample.image_bytes, ...(Number.isSafeInteger(sample.seed) && { seed: sample.seed }) };
    sidecar = await startSidecar(join(directory, 'pdf-service'));
    report.index = await verifyIndex({ db, api, origin, headers, sidecar, result: complete.result,
      size, digest, pages: sample.pages, plan: pinned, hashFile });
  }
  console.log(JSON.stringify(report, null, 2));
  if (process.env.LARGE_UPLOAD_REPORT) await writeFile(process.env.LARGE_UPLOAD_REPORT, JSON.stringify(report, null, 2));
  if (process.env.LARGE_UPLOAD_SERVE_STATE) {
    await writeFile(process.env.LARGE_UPLOAD_SERVE_STATE, JSON.stringify({ origin, token, document_id: complete.result.id, revision_id: complete.result.revision_id, directory }), { mode: 0o600, flag: 'wx' });
    console.log('Acceptance server is ready; waiting for SIGTERM');
    await new Promise(resolve => { process.once('SIGTERM', resolve); process.once('SIGINT', resolve); });
  }
} finally {
  await cleanup.disposeAsync();
}
