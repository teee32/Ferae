import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pdfFixture } from '../support/fixtures.mjs';

const binary = process.env.FERAE_RUST_PDF_BINARY || resolve('target/debug/ferae-pdf-service');
const enabled = process.env.FERAE_RUST_PDF_TESTS === '1' && existsSync(binary);
const token = 'synthetic-rust-pdf-service-credential-1234567890';
const headers = { authorization: `Bearer ${token}` };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
async function until(check) {
  for (let i = 0; i < 100; i++) { if (await check()) return; await delay(20); }
  throw new Error('Condition did not become true');
}
async function setup(t, { fake = false, ...extra } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'ferae-rust-pdf-'));
  const data = join(directory, 'data'); await mkdir(data);
  const portServer = createServer(); await new Promise(resolveListen => portServer.listen(0, '127.0.0.1', resolveListen));
  const port = portServer.address().port; await new Promise(resolveClose => portServer.close(resolveClose));
  const tools = fake ? join(directory, 'tools') : '/usr';
  if (fake) {
    await mkdir(tools);
    await writeFile(join(tools, 'pdfinfo'), '#!/bin/sh\nif [ "$1" = "-v" ]; then printf "pdfinfo version fixture-1\\n" >&2; else printf "Pages: 1\\nEncrypted: no\\n"; fi\n', { mode: 0o700 });
    await writeFile(join(tools, 'pdftotext'), '#!/bin/sh\nprintf "%s" "$$" > "' + join(directory, 'engine.pid') + '"\nexec /bin/sleep 60\n', { mode: 0o700 });
    await writeFile(join(tools, 'pdftoppm'), '#!/bin/sh\nprintf invalid\n', { mode: 0o700 });
  }
  const engine = name => fake ? join(tools, name) : join(tools, 'bin', name);
  const child = spawn(binary, [], { env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), PDF_SERVICE_TOKEN: token, PDF_SERVICE_TOKEN_FILE: '', PDF_DATA_DIR: data, PDF_TOOL_ROOT: tools, PDFINFO_BIN: engine('pdfinfo'), PDFTOTEXT_BIN: engine('pdftotext'), PDFTOPPM_BIN: engine('pdftoppm'), PDF_SANDBOX_MODE: 'container', PDF_ENGINE_BUILD_ID: 'fixture-build-1', PDF_CACHE_IDLE_MS: '1800000', ...extra }, stdio: ['ignore', 'ignore', 'pipe'] });
  let errors = ''; child.stderr.on('data', chunk => { errors += chunk; });
  const done = new Promise(resolveDone => child.once('exit', resolveDone));
  async function stop() { if (child.exitCode === null) { child.kill('SIGTERM'); await Promise.race([done, delay(3000).then(() => { if (child.exitCode === null) child.kill('SIGKILL'); })]); } }
  t.after(async () => { await stop(); await done; await rm(directory, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${port}`;
  await until(async () => {
    if (child.exitCode !== null) throw new Error(`PDF service failed to start: ${errors}`);
    return fetch(`${url}/health`).then(response => response.ok, () => false);
  });
  const upload = (bytes = pdfFixture(), override = {}) => fetch(`${url}/sources`, { method: 'POST', headers: { ...headers, 'content-type': 'application/pdf', 'x-content-sha256': sha(bytes), ...override }, body: bytes });
  return { child, directory, data, url, upload, stop };
}

test('Rust PDF preserves the real Poppler byte-stream HTTP contract', { skip: !enabled || !existsSync('/usr/bin/pdfinfo') }, async t => {
  const { url, upload } = await setup(t);
  assert.equal((await fetch(`${url}/sources`, { method: 'POST', body: pdfFixture() })).status, 401);
  const uploaded = await upload(); assert.equal(uploaded.status, 201);
  const source = await uploaded.json(); assert.equal(source.sha256, sha(pdfFixture()));
  assert.equal(source.engine_build_id, 'fixture-build-1');
  const metadata = await (await fetch(`${url}/sources/${source.source_id}`, { headers })).json();
  assert.equal(metadata.pages, 1);
  const text = await fetch(`${url}/sources/${source.source_id}/pages/1/text?priority=preview`, { headers });
  assert.equal(text.status, 200); assert.equal(text.headers.get('cache-control'), 'private, no-store, no-transform');
  assert.equal(text.headers.get('x-pdf-engine-build-id'), source.engine_build_id);
  assert.match(await text.text(), /Thermal/u);
  const image = await fetch(`${url}/sources/${source.source_id}/pages/1/image`, { headers });
  assert.equal(image.headers.get('content-type'), 'image/jpeg');
  const jpeg = Buffer.from(await image.arrayBuffer()); assert.deepEqual([...jpeg.subarray(0, 2)], [255, 216]); assert.ok(jpeg.length > 1000);
  const duplicate = await upload(); assert.equal(duplicate.status, 200); assert.equal((await duplicate.json()).source_id, source.source_id);
  assert.equal((await fetch(`${url}/sources/${source.source_id}/pages/2/text`, { headers })).status, 404);
  assert.equal((await fetch(`${url}/sources/${source.source_id}`, { headers, method: 'DELETE' })).status, 200);
  assert.equal((await fetch(`${url}/sources/${source.source_id}`, { headers })).status, 404);
});

test('Rust PDF distinguishes encrypted and malformed sources from valid pages without text', { skip: !enabled || !existsSync('/usr/bin/pdfinfo') }, async t => {
  const { url, upload } = await setup(t);
  // Synthetic blank page, generated with pypdf RC4-128 and password fixture-only.
  const encrypted = Buffer.from('JVBERi0xLjMKJeLjz9MKMSAwIG9iago8PAovUHJvZHVjZXIgPDJkZjA1YTVhY2E+Cj4+CmVuZG9iagoyIDAgb2JqCjw8Ci9UeXBlIC9QYWdlcwovQ291bnQgMQovS2lkcyBbIDQgMCBSIF0KPj4KZW5kb2JqCjMgMCBvYmoKPDwKL1R5cGUgL0NhdGFsb2cKL1BhZ2VzIDIgMCBSCj4+CmVuZG9iago0IDAgb2JqCjw8Ci9UeXBlIC9QYWdlCi9SZXNvdXJjZXMgPDwKPj4KL01lZGlhQm94IFsgMC4wIDAuMCA2MTIgNzkyIF0KL1BhcmVudCAyIDAgUgo+PgplbmRvYmoKNSAwIG9iago8PAovViAyCi9SIDMKL0xlbmd0aCAxMjgKL1AgNDI5NDk2NzI5MgovRmlsdGVyIC9TdGFuZGFyZAovTyA8YjU5ZGNiMjRiYzJhNmQwYjg3ZjI2ODE0ZTEyZTczYmQ2NzAwYjUyYTQzY2M4MmUxMzhlMGFmZDg4YzNkOWVlMD4KL1UgPDY1ZTk5YmQyYzU3M2UwNDhmOWQyNDlmMzZmNWQ1MjA1MjhiZjRlNWU0ZTc1OGE0MTY0MDA0ZTU2ZmZmYTAxMDg+Cj4+CmVuZG9iagp4cmVmCjAgNgowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMTUgMDAwMDAgbiAKMDAwMDAwMDA1OSAwMDAwMCBuIAowMDAwMDAwMTE4IDAwMDAwIG4gCjAwMDAwMDAxNjcgMDAwMDAgbiAKMDAwMDAwMDI2MSAwMDAwMCBuIAp0cmFpbGVyCjw8Ci9TaXplIDYKL1Jvb3QgMyAwIFIKL0luZm8gMSAwIFIKL0lEIFsgPDM1NjEzMTMyNjIzNzY0MzczODM1NjEzNjY0MzUzNTM3MzUzNjM5NjI2MjM3MzA2NDMyMzQzMjMyNjEzNzMwMzk+IDwzNTYxMzEzMjYyMzc2NDM3MzgzNTYxMzY2NDM1MzUzNzM1MzYzOTYyNjIzNzMwNjQzMjM0MzIzMjYxMzczMDM5PiBdCi9FbmNyeXB0IDUgMCBSCj4+CnN0YXJ0eHJlZgo0NzYKJSVFT0YK', 'base64');
  const locked = await (await upload(encrypted)).json();
  const lockedResponse = await fetch(`${url}/sources/${locked.source_id}`, { headers });
  assert.equal(lockedResponse.status, 422); assert.equal((await lockedResponse.json()).error.code, 'pdf_encrypted');
  const malformed = await (await upload(Buffer.from('%PDF-1.4\nnot a valid document'))).json();
  const malformedResponse = await fetch(`${url}/sources/${malformed.source_id}`, { headers });
  assert.equal(malformedResponse.status, 422); assert.equal((await malformedResponse.json()).error.code, 'pdf_processing_failed');
  const blank = Buffer.from(pdfFixture().toString().replace(/\([^)]*\)/g, match => '(' + ' '.repeat(match.length - 2) + ')'));
  const empty = await (await upload(blank)).json();
  const text = await fetch(`${url}/sources/${empty.source_id}/pages/1/text`, { headers });
  assert.equal(text.status, 200); assert.doesNotMatch(await text.text(), /<word\b/u);
  assert.equal((await fetch(`${url}/sources/${empty.source_id}/pages/1/image`, { headers })).status, 200);
});

test('Rust PDF validates streams, releases aborted uploads and preserves foreign cache files', { skip: !enabled || process.platform !== 'linux' }, async t => {
  const { url, upload, data } = await setup(t, { fake: true, PDF_MAX_SOURCE_BYTES: String(pdfFixture().length) });
  await writeFile(join(data, 'foreign'), 'keep');
  assert.equal((await upload(pdfFixture(), { 'x-content-sha256': '0'.repeat(64) })).status, 422);
  assert.equal((await upload(Buffer.concat([pdfFixture(), Buffer.from('x')]))).status, 413);
  assert.equal((await upload(Buffer.from('not a PDF'))).status, 415);
  await until(async () => !(await readdir(data)).some(name => name.startsWith('source-')));
  const bytes = pdfFixture();
  const incoming = request(`${url}/sources`, { method: 'POST', headers: { ...headers, 'content-type': 'application/pdf', 'content-length': bytes.length, 'x-content-sha256': sha(bytes) } });
  incoming.on('error', () => {}); incoming.write(bytes.subarray(0, 32));
  await until(async () => (await readdir(data)).some(name => name.startsWith('source-')));
  incoming.destroy();
  await until(async () => !(await readdir(data)).some(name => name.startsWith('source-')));
  assert.equal(await readFile(join(data, 'foreign'), 'utf8'), 'keep');
});

test('Rust PDF disconnect kills the active engine and frees cache leases', { skip: !enabled || process.platform !== 'linux' }, async t => {
  const { url, upload, directory, stop } = await setup(t, { fake: true, PDF_CACHE_SOURCES: '1' });
  const source = await (await upload()).json();
  const controller = new AbortController();
  const pending = fetch(`${url}/sources/${source.source_id}/pages/1/text`, { headers, signal: controller.signal });
  const rejection = assert.rejects(pending);
  await until(() => existsSync(join(directory, 'engine.pid')));
  const pid = Number(await readFile(join(directory, 'engine.pid'), 'utf8'));
  assert.equal((await fetch(`${url}/sources/${source.source_id}`, { method: 'DELETE', headers })).status, 409);
  assert.equal((await upload(Buffer.concat([pdfFixture(), Buffer.from('\n% different')]))).status, 503);
  controller.abort(); await rejection;
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
  assert.equal((await fetch(`${url}/sources/${source.source_id}`, { method: 'DELETE', headers })).status, 200);
  await stop();
});

test('Rust PDF cache reservations evict only idle sources and handles expire', { skip: !enabled || process.platform !== 'linux' }, async t => {
  const { url, upload } = await setup(t, { fake: true, PDF_CACHE_SOURCES: '1', PDF_CACHE_IDLE_MS: '150' });
  const first = await (await upload()).json();
  const second = await (await upload(Buffer.concat([pdfFixture(), Buffer.from('\n% second')]))).json();
  assert.notEqual(first.source_id, second.source_id);
  assert.equal((await fetch(`${url}/sources/${first.source_id}`, { headers })).status, 404);
  assert.equal((await fetch(`${url}/sources/${second.source_id}`, { headers })).status, 200);
  await delay(220);
  assert.equal((await fetch(`${url}/sources/${second.source_id}`, { headers })).status, 404);
  assert.equal((await upload()).status, 201);
});

test('Rust PDF shutdown cancels an active process and removes only owned cache entries', { skip: !enabled || process.platform !== 'linux' }, async t => {
  const { url, upload, directory, data, stop } = await setup(t, { fake: true });
  const source = await (await upload()).json();
  await writeFile(join(data, 'foreign'), 'keep');
  const pending = fetch(`${url}/sources/${source.source_id}/pages/1/text`, { headers }).catch(() => null);
  await until(() => existsSync(join(directory, 'engine.pid')));
  const pid = Number(await readFile(join(directory, 'engine.pid'), 'utf8'));
  await stop(); await pending;
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
  assert.equal((await readdir(data)).filter(name => name.startsWith('source-')).length, 0);
  assert.equal(await readFile(join(data, 'foreign'), 'utf8'), 'keep');
});
