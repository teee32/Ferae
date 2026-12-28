import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchDocumentService } from '../../server/research/connector-fetch.js';
import { parseWithDocling } from '../../server/research/docling.js';
import { HttpError } from '../../server/errors.js';

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

test('document connectors preserve direct requests but never follow source or credential redirects', async () => {
  let targetCalls = 0;
  let receivedBody = '';
  let receivedKey: string | undefined;
  let location = '';
  let status = 307;
  const target = createServer((request, response) => { targetCalls++; request.resume(); response.end('unexpected destination'); });
  const origin = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    if (request.url === '/direct') {
      receivedBody = Buffer.concat(chunks).toString();
      receivedKey = request.headers['x-api-key'] as string | undefined;
      response.end('ok');
    } else if (request.url === '/redirect') {
      response.writeHead(status, { location }); response.end();
    } else { targetCalls++; response.end('unexpected destination'); }
  });
  const targetUrl = await listen(target);
  const originUrl = await listen(origin);
  try {
    for (const service of ['docling', 'compiler'] as const) {
      const options = { method: 'POST', headers: { 'X-Api-Key': 'synthetic-key', Authorization: 'Bearer synthetic-key' }, body: 'synthetic private source' };
      assert.equal(await (await fetchDocumentService(`${originUrl}/direct`, options, service)).text(), 'ok');
      assert.equal(receivedBody, options.body); assert.equal(receivedKey, 'synthetic-key');
      for (status of [301, 302, 303, 307, 308]) {
        for (location of [`${targetUrl}/target`, `${originUrl}/target`]) {
          await assert.rejects(fetchDocumentService(`${originUrl}/redirect`, options, service), (error: unknown) => {
            assert.ok(error instanceof HttpError);
            assert.equal(error.code, `${service}_connection_failed`);
            assert.match(error.message, /重定向/u);
            assert.doesNotMatch(error.message, /synthetic|127\.0\.0\.1/u);
            return true;
          });
        }
      }
      assert.equal(targetCalls, 0, 'redirect destinations must never receive requests');
      const controller = new AbortController();
      const reason = new Error('synthetic cancellation'); controller.abort(reason);
      await assert.rejects(fetchDocumentService(`${originUrl}/direct`, { ...options, signal: controller.signal }, service), error => error === reason);
    }
  } finally { await Promise.all([close(origin), close(target)]); }
});

test('Docling adapter rejects a cross-origin 307 before disclosing PDF or X-Api-Key', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ferae-connector-security-'));
  const filename = join(directory, 'fixture.pdf');
  await writeFile(filename, '%PDF-1.7\nsynthetic private source');
  let targetCalls = 0;
  const target = createServer((request, response) => { targetCalls++; request.resume(); response.end('{}'); });
  const targetUrl = await listen(target);
  const origin = createServer((request, response) => { request.resume(); response.writeHead(307, { location: targetUrl }); response.end(); });
  const originUrl = await listen(origin);
  const names = ['DOCLING_SERVICE_URL', 'DOCLING_SERVICE_TOKEN', 'DOCLING_SERVICE_TOKEN_FILE'] as const;
  const previous = names.map(name => process.env[name]);
  process.env.DOCLING_SERVICE_URL = originUrl;
  process.env.DOCLING_SERVICE_TOKEN = 'synthetic-key';
  delete process.env.DOCLING_SERVICE_TOKEN_FILE;
  try {
    await assert.rejects(parseWithDocling({ id: 'fixture', document_id: 'fixture', hash: 'fixture', filename: 'fixture.pdf', mime: 'application/pdf', storage_path: filename, byte_size: String((await stat(filename)).size), parse_status: 'queued', format: 'pdf', current_revision_id: 'fixture' }), (error: unknown) => error instanceof HttpError && error.code === 'docling_connection_failed');
    assert.equal(targetCalls, 0);
  } finally {
    names.forEach((name, index) => { if (previous[index] === undefined) delete process.env[name]; else process.env[name] = previous[index]; });
    await Promise.all([close(origin), close(target)]);
    await rm(directory, { recursive: true, force: true });
  }
});
