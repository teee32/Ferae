import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createPdfServer, PdfServiceError, ProcessQueue, runPdfProcess } from '../../deploy/pdf/service.mjs';
import { poppler } from '../support/poppler.mjs';
import { pdfFixture } from '../support/fixtures.mjs';

const token = 'synthetic-pdf-service-credential-1234567890';
const headers = { authorization: `Bearer ${token}` };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const fakeVersion = Buffer.from('pdfinfo version test-1\n');
const fakeExecute = async (_binary, args) => args[0] === '-v' ? fakeVersion : Buffer.from('Pages: 1\nEncrypted: no\n');

async function setup(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'ferae-pdf-service-test-'));
  const server = await createPdfServer({ token, dataDir: directory, minFreeBytes: 1, ...options });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(async () => { await server.stop(); await rm(directory, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${server.address().port}`;
  async function upload(bytes = pdfFixture(), overrides = {}) {
    return fetch(`${url}/sources`, { method: 'POST', headers: { ...headers, 'content-type': 'application/pdf', 'x-content-sha256': sha(bytes), ...overrides }, body: bytes });
  }
  return { directory, server, url, upload };
}

test('PDF service rejects unauthorized, oversized and corrupt transfers without retaining a source', async t => {
  const bytes = pdfFixture();
  const { server, url, upload } = await setup(t, { execute: fakeExecute, maxSourceBytes: bytes.length });
  assert.equal((await fetch(`${url}/health`)).status, 200);
  assert.equal((await fetch(`${url}/sources`, { method: 'POST', body: bytes })).status, 401);
  assert.equal((await upload(Buffer.concat([bytes, Buffer.from('x')]))).status, 413);
  const wrongHash = await upload(bytes, { 'x-content-sha256': '0'.repeat(64) });
  assert.equal(wrongHash.status, 422);
  assert.equal((await wrongHash.json()).error.code, 'pdf_hash_mismatch');
  assert.equal((await upload(Buffer.from('not a pdf'))).status, 415);
  assert.deepEqual(server.pdfState(), { sources: 0, reserved_bytes: 0, active: false, queued: 0 });
  for (const path of ['/sources/../../etc/passwd', '/sources/%2fetc%2fpasswd', '/sources/00000000-0000-4000-8000-000000000000/pages/0/text']) {
    assert.equal((await fetch(url + path, { headers })).status, 404);
  }
});

test('legacy PDF build identity is optional and never changes the reported upstream version', async t => {
  for (const engineBuildId of [undefined, 'a'.repeat(64), 'b'.repeat(64)]) {
    const { url, upload } = await setup(t, { execute: fakeExecute, engineBuildId });
    const health = await (await fetch(`${url}/health`)).json();
    assert.equal(health.engine_version, 'test-1'); assert.equal(health.engine_build_id, engineBuildId);
    const source = await (await upload()).json();
    assert.equal(source.engine_version, 'test-1'); assert.equal(source.engine_build_id, engineBuildId);
    const response = await fetch(`${url}/sources/${source.source_id}/pages/1/text`, { headers });
    assert.equal(response.status, 200); assert.equal(response.headers.get('x-pdf-engine-version'), 'test-1');
    assert.equal(response.headers.get('x-pdf-engine-build-id'), engineBuildId ?? null);
  }
  for (const engineBuildId of ['', 'injected\r\nheader', 'a'.repeat(97), 42]) await assert.rejects(createPdfServer({ token, engineBuildId }), /Invalid PDF engine build identity/);
});

test('PDF service streams actual PDF bytes through Poppler metadata, text and page image', { skip: !poppler }, async t => {
  const { directory, url, upload } = await setup(t, { binaries: poppler });
  const bytes = pdfFixture();
  const response = await upload(bytes);
  assert.equal(response.status, 201);
  const source = await response.json();
  assert.equal(source.size, bytes.length);
  assert.equal(source.sha256, sha(bytes));
  const info = await fetch(`${url}/sources/${source.source_id}`, { headers });
  const metadata = await info.json();
  assert.equal(metadata.pages, 1);
  assert.match(metadata.engine_version, /^\d+\./u);
  const text = await fetch(`${url}/sources/${source.source_id}/pages/1/text?priority=preview`, { headers });
  assert.equal(text.status, 200);
  assert.match(text.headers.get('content-type'), /application\/xml/u);
  assert.match(text.headers.get('cache-control'), /private, no-store/u);
  const xml = await text.text();
  assert.match(xml, /Thermal/u);
  assert.match(xml, /<page width="612\.000000" height="792\.000000"/u);
  const image = await fetch(`${url}/sources/${source.source_id}/pages/1/image?priority=preview`, { headers });
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/jpeg');
  const jpeg = Buffer.from(await image.arrayBuffer());
  assert.deepEqual([...jpeg.subarray(0, 2)], [0xff, 0xd8]);
  assert.ok(jpeg.length > 1000 && jpeg.length < 16 * 1024 * 1024);
  assert.equal((await fetch(`${url}/sources/${source.source_id}/pages/2/text`, { headers })).status, 404);
  const duplicate = await upload(bytes);
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json()).source_id, source.source_id);
  const folder = (await readdir(directory))[0];
  assert.equal(sha(await readFile(join(directory, folder, 'input.pdf'))), source.sha256);
  assert.equal((await fetch(`${url}/sources/${source.source_id}`, { method: 'DELETE', headers })).status, 200);
  assert.equal((await fetch(`${url}/sources/${source.source_id}`, { headers })).status, 404);
});

test('PDF cache accounts for source reservations, evicts idle data and expires source handles', async t => {
  let time = 1000;
  const { server, url, upload } = await setup(t, { execute: fakeExecute, maxSources: 1, now: () => time, idleMs: 1000 });
  const first = await (await upload()).json();
  const second = await (await upload(Buffer.concat([pdfFixture(), Buffer.from('\n% other source\n')]))).json();
  assert.equal(server.pdfState().sources, 1);
  assert.equal((await fetch(`${url}/sources/${first.source_id}`, { headers })).status, 404);
  assert.equal((await fetch(`${url}/sources/${second.source_id}`, { headers })).status, 200);
  time += 1001;
  assert.equal((await fetch(`${url}/sources/${second.source_id}`, { headers })).status, 404);
  const third = await upload();
  assert.equal(third.status, 201);
  assert.equal(server.pdfState().sources, 1);
});

test('an interrupted source stream releases its private file and disk reservation', async t => {
  const { server, directory, url } = await setup(t, { execute: fakeExecute });
  const bytes = pdfFixture();
  const req = request(`${url}/sources`, { method: 'POST', headers: { ...headers, 'content-type': 'application/pdf', 'content-length': bytes.length, 'x-content-sha256': sha(bytes) } });
  req.on('error', () => undefined);
  req.write(bytes.subarray(0, 32));
  for (let i = 0; i < 50 && server.pdfState().sources === 0; i++) await delay(10);
  assert.equal(server.pdfState().sources, 1);
  req.destroy();
  for (let i = 0; i < 50 && server.pdfState().sources; i++) await delay(10);
  assert.equal(server.pdfState().sources, 0);
  // The reservation is released before the private directory is unlinked.
  for (let i = 0; i < 50 && (await readdir(directory)).length; i++) await delay(10);
  assert.deepEqual(await readdir(directory), []);
});

test('process scheduling serializes engines, prioritizes previews and removes cancelled queued work', async () => {
  const queue = new ProcessQueue();
  const calls = [];
  let release;
  const first = queue.run(async () => { calls.push('first'); await new Promise(resolve => { release = resolve; }); });
  await delay(0);
  const second = queue.run(async () => { calls.push('batch'); });
  const third = queue.run(async () => { calls.push('preview'); }, { priority: 'preview' });
  const abort = new AbortController();
  const fourth = queue.run(async () => { calls.push('cancelled'); }, { signal: abort.signal });
  const rejected = assert.rejects(fourth, error => error.code === 'request_cancelled');
  abort.abort();
  release();
  await Promise.all([first, second, third, rejected]);
  assert.deepEqual(calls, ['first', 'preview', 'batch']);
  queue.close();
  await assert.rejects(queue.run(() => undefined), error => error.code === 'service_stopping');
});

test('active page requests prevent eviction and are cancelled on disconnect and service shutdown', async t => {
  let started = 0;
  let cancelled = 0;
  const execute = async (binary, args, options) => {
    if (binary.endsWith('/pdfinfo')) return fakeExecute(binary, args);
    started++;
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        cancelled++;
        reject(new PdfServiceError(499, 'request_cancelled', 'PDF request was cancelled.'));
      }, { once: true });
    });
  };
  const { server, url, upload } = await setup(t, { execute, maxSources: 1 });
  const source = await (await upload()).json();
  const controller = new AbortController();
  const first = fetch(`${url}/sources/${source.source_id}/pages/1/text`, { headers, signal: controller.signal });
  const firstRejects = assert.rejects(first);
  for (let i = 0; i < 50 && !started; i++) await delay(10);
  assert.equal(started, 1);
  assert.equal((await fetch(`${url}/sources/${source.source_id}`, { method: 'DELETE', headers })).status, 409);
  assert.equal((await upload(Buffer.concat([pdfFixture(), Buffer.from('\n% other\n')]))).status, 503);
  controller.abort();
  await firstRejects;
  for (let i = 0; i < 50 && !cancelled; i++) await delay(10);
  assert.equal(cancelled, 1);
  const second = fetch(`${url}/sources/${source.source_id}/pages/1/text`, { headers });
  const secondRejects = assert.rejects(second);
  for (let i = 0; i < 50 && started < 2; i++) await delay(10);
  assert.equal(started, 2);
  await server.stop();
  await secondRejects;
  assert.equal(cancelled, 2);
  assert.equal(server.pdfState().sources, 0);
});

test('engine execution bounds stdout and time, supports cancellation and excludes inherited credentials', async () => {
  await assert.rejects(runPdfProcess(process.execPath, ['-e', 'process.stdout.write("x".repeat(8192))'], { maxOutput: 1024 }), error => error.code === 'pdf_output_limit');
  await assert.rejects(runPdfProcess(process.execPath, ['-e', 'setTimeout(()=>{},10000)'], { timeout: 30 }), error => error.code === 'pdf_timeout');
  const abort = new AbortController();
  const pending = runPdfProcess(process.execPath, ['-e', 'setTimeout(()=>{},10000)'], { signal: abort.signal });
  const rejection = assert.rejects(pending, error => error.code === 'request_cancelled');
  abort.abort();
  await rejection;
  const previous = process.env.FERAE_PDF_TEST_CREDENTIAL;
  try {
    process.env.FERAE_PDF_TEST_CREDENTIAL = 'synthetic-credential';
    const output = await runPdfProcess(process.execPath, ['-e', 'process.stdout.write(String(process.env.FERAE_PDF_TEST_CREDENTIAL))']);
    assert.equal(output.toString(), 'undefined');
  } finally {
    if (previous === undefined) delete process.env.FERAE_PDF_TEST_CREDENTIAL;
    else process.env.FERAE_PDF_TEST_CREDENTIAL = previous;
  }
});

test('Poppler child resource policy applies an actual kernel address-space limit', { skip: process.platform !== 'linux' || !existsSync('/usr/bin/prlimit') }, async () => {
  const limit = await runPdfProcess('/bin/sh', ['-c', 'ulimit -v; ulimit -c'], { limitResources: true });
  assert.deepEqual(limit.toString().trim().split('\n'), ['1572864', '0']);
  if (existsSync('/usr/bin/python3')) {
    const result = await runPdfProcess('/usr/bin/python3', ['-c', 'try:\n bytearray(2 * 1024 ** 3)\n raise SystemExit(2)\nexcept MemoryError:\n print("allocation-limited")'], { limitResources: true });
    assert.equal(result.toString().trim(), 'allocation-limited');
  }
});

test('startup removes only owned disposable cache directories and never unrelated data', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ferae-pdf-cache-startup-'));
  const owned = join(directory, 'source-00000000-0000-4000-8000-000000000001-cache');
  const foreign = join(directory, 'source-00000000-0000-4000-8000-000000000002-user');
  await mkdir(owned); await mkdir(foreign);
  await writeFile(join(owned, '.owner'), 'vibe-pdf-source-v1');
  await writeFile(join(owned, 'input.pdf'), pdfFixture());
  await writeFile(join(foreign, 'user-file'), 'keep me');
  const server = await createPdfServer({ token, dataDir: directory, execute: fakeExecute });
  t.after(async () => { await server.stop(); await rm(directory, { recursive: true, force: true }); });
  assert.equal(existsSync(owned), false);
  assert.equal(await readFile(join(foreign, 'user-file'), 'utf8'), 'keep me');
});
