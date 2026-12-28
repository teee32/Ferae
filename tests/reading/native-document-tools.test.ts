// Explicit Linux acceptance. Requires a disposable *_test database, bwrap,
// LibreOffice (system or managed), Tesseract with eng and a Latin sans font.
// FERAE_INTEGRATION_TESTS=1 FERAE_NATIVE_DOCUMENT_TESTS=1 node --env-file="$TEST_ENV" \
//   --import tsx --test --test-concurrency=1 tests/reading/native-document-tools.test.ts
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { deflateSync } from 'node:zlib';
import { zipSync } from 'fflate';
import { digest } from '../../server/research/text.js';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';
import { taskDatabase } from '../agents/tool-task-fixture.js';

// Only a package relationship and an ordinary Word main part. No macros,
// linked objects, external relationships, fonts or precomputed derivative.
function officeDocument() {
  return Buffer.from(zipSync({
    '[Content_Types].xml': Buffer.from(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
    </Types>`),
    '_rels/.rels': Buffer.from(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`),
    'word/document.xml': Buffer.from(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body><w:p><w:r><w:t>Cobalt Library Research</w:t></w:r></w:p></w:body>
    </w:document>`),
  }));
}

// Embed one grayscale image. There are no PDF text operators, fonts or
// alternative text. The first, non-OCR parse must publish an empty index.
async function scan() {
  const { createCanvas } = await import('@napi-rs/canvas');
  const width = 1200, height = 800;
  const ctx = createCanvas(width, height).getContext('2d');
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = 'black';
  ctx.font = '64px "DejaVu Sans", sans-serif';
  ctx.fillText('Copper River Archive', 100, 260);
  ctx.fillText('Silver Forest Project', 100, 410);
  ctx.fillText('Annual Review Paper', 100, 560);
  const pixels = ctx.getImageData(0, 0, width, height).data;
  const gray = Buffer.alloc(width * height);
  for (let i = 0; i < gray.length; i++) gray[i] = pixels[4 * i]!;
  const image = deflateSync(gray);
  const content = 'q 600 0 0 400 0 0 cm /Scan Do Q';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 400] /Resources << /XObject << /Scan 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${image.length} >>\nstream\n${image.toString('latin1')}\nendstream`,
  ];
  let bytes = '%PDF-1.7\n';
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    offsets.push(bytes.length);
    bytes += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const offset = bytes.length;
  bytes += `xref\n0 6\n0000000000 65535 f \n${offsets.map(n => String(n).padStart(10, '0') + ' 00000 n \n').join('')}`;
  return Buffer.from(bytes + `trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n${offset}\n%%EOF\n`, 'latin1');
}

interface Uploaded { id: string; revision_id: string; job_id: string }
interface Block {
  id: string; document_id: string; revision_id: string; text: string; content_hash: string;
  locator: { type: string; page: number; quote: string; revision_id: string; rects: number[][] };
}

test('real sandboxed document tools preserve private originals and publish cited text', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1' || process.env.FERAE_NATIVE_DOCUMENT_TESTS !== '1',
  timeout: 240_000,
}, async t => {
  requireDisposableDatabase();
  assert.equal(process.platform, 'linux');
  const directory = await mkdtemp(join(tmpdir(), 'ferae-native-documents-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  Object.assign(process.env, { DATA_DIR: directory, INDEX_ENRICHMENT_ENABLED: 'false',
    FERAE_OCR_LANGUAGES: 'eng', FERAE_BATCH_SLOTS: '1' });
  delete process.env.PDF_SERVICE_URL;
  delete process.env.DOCLING_SERVICE_URL;
  const db = await taskDatabase(t);
  const { createApp } = await import('../../server/app.js');
  const { config } = await import('../../server/config.js');
  const { hashToken } = await import('../../server/auth.js');
  const { startResearchWorker } = await import('../../server/research/worker.js');
  const { closeProcessingWorker } = await import('../../server/processing/client.js');
  const workspace = randomUUID();
  await db.query("INSERT INTO workspaces(id,name) VALUES ($1,'Native document tests')", [workspace]);
  async function member(role: 'admin' | 'member') {
    const id = randomUUID(), token = randomBytes(32).toString('base64url');
    await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$4)', [id, workspace, id, role]);
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
      [randomUUID(), id, hashToken(token)]);
    return { cookie: 'ferae_session=' + token, origin: config.publicOrigin };
  }
  const owner = await member('member'), outsider = await member('admin');
  const app = await createApp({ agentWorker: false, executorWorker: false, logger: false });
  const request = async (route: string, status = 200, headers: Record<string, string> = owner, payload?: object) => {
    const response = await app.inject({ method: payload ? 'POST' : 'GET', url: '/api/v1' + route, headers, payload });
    assert.equal(response.statusCode, status, `${route} returned HTTP ${response.statusCode}`);
    return response;
  };
  const json = async (path: string) => (await request(path)).json();
  async function upload(filename: string, bytes: Buffer): Promise<Uploaded> {
    const boundary = randomUUID();
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      bytes, Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const response = await request('/documents', 201, { ...owner, 'content-type': 'multipart/form-data; boundary=' + boundary }, body);
    const uploaded = response.json();
    assert.ok(uploaded.job_id && uploaded.revision_id && uploaded.current_revision_id === uploaded.revision_id);
    return uploaded;
  }
  async function waitForJob(job: string) {
    const signal = AbortSignal.timeout(100_000);
    for (;;) {
      const state = await json('/jobs/' + job);
      if (!['queued', 'running'].includes(state.status)) {
        assert.equal(state.status, 'succeeded', state.error_code ?? state.status);
        return state.result;
      }
      await delay(300, undefined, { signal });
    }
  }
  async function verify(source: Uploaded, bytes: Buffer, target: string, query: string, parser: string) {
    const { id, revision_id: revision } = source;
    const path = '/documents/' + id;
    const pin = '?revision_id=' + revision;
    const current = await json(path);
    assert.equal(current.current_revision_id, revision);
    assert.equal(current.parse_status, 'ready');
    assert.equal(current.revisions.length, revision === target ? 1 : 2);
    const original = await request(path + '/file');
    assert.equal(original.headers.etag, '"' + digest(bytes) + '"');
    assert.deepEqual(original.rawPayload, bytes);
    const blocks = await json(path + '/blocks' + pin);
    assert.equal(blocks.index.parser_version, parser);
    const block = blocks.items.find((b: Block) => b.text.includes(query)) as Block | undefined;
    assert.ok(block);
    assert.equal(block.revision_id, revision);
    assert.equal(block.content_hash, digest(block.text));
    assert.equal(block.locator.type, 'pdf');
    assert.equal(block.locator.revision_id, target);
    assert.equal(block.locator.page, 1);
    assert.equal(block.locator.quote, block.text);
    assert.ok(block.locator.rects.length);
    for (const rect of block.locator.rects) {
      assert.equal(rect.length, 4);
      assert.ok(rect.every(v => v >= 0 && v <= 1));
      assert.ok(rect[2]! > 0 && rect[3]! > 0 && rect[0]! + rect[2]! <= 1.001 && rect[1]! + rect[3]! <= 1.001);
    }
    const search = '/search?mode=fulltext&q=' + encodeURIComponent(query);
    const hit = (await json(search)).items.find((b: Block) => b.id === block.id);
    assert.ok(hit);
    assert.equal(hit.document_id, id);
    assert.equal(hit.revision_id, revision);
    assert.equal(hit.source_block_id, block.id);
    assert.deepEqual(hit.locator, block.locator);
    assert.deepEqual((await json(path + '/blocks' + pin + '&block_id=' + hit.source_block_id)).items, [block]);
    assert.deepEqual((await request(search, 200, outsider)).json().items, []);
    await request(path + '/file' + pin, 401, {});
    for (const route of [path, path + '/file' + pin, path + '/derived' + pin, path + '/blocks' + pin,
      path + '/file?revision_id=' + target, '/jobs/' + source.job_id]) await request(route, 404, outsider);
    await request('/jobs', 404, outsider, { kind: 'parse', document_id: id, revision_id: revision });
    return block;
  }
  let stop: (() => Promise<void>) | undefined;
  try {
    await app.ready();
    const tools = await json('/document-tools');
    assert.equal(tools.sandbox.kind, 'bubblewrap');
    assert.equal(tools.sandbox.available, true);
    assert.equal(tools.parsers.ocr.available, true, tools.parsers.ocr.reason);
    for (const tool of ['libreoffice', 'tesseract']) {
      assert.equal(tools.items.find((item: { id: string }) => item.id === tool)?.installed, true, tool);
    }
    stop = await startResearchWorker();
    await t.test('Word upload creates a distinct PDF and reindexing reuses the same artifact', async () => {
      const docx = officeDocument(), source = await upload('research.docx', docx);
      const result = await waitForJob(source.job_id);
      const derived = async () => json('/documents/' + source.id + '/derived?revision_id=' + source.revision_id);
      const relation = await derived();
      assert.equal(relation.pdf_source_revision_id, source.revision_id);
      assert.ok(relation.pdf_revision_id && relation.pdf_revision_id !== source.revision_id);
      assert.equal(result.pdf_revision_id, relation.pdf_revision_id);
      const file = await request('/documents/' + source.id + '/file?revision_id=' + relation.pdf_revision_id);
      assert.equal(file.headers['content-type'], 'application/pdf');
      assert.equal(file.rawPayload.length, relation.pdf_byte_size);
      assert.equal(file.rawPayload.subarray(0, 5).toString(), '%PDF-');
      assert.equal(file.headers.etag, '"' + digest(file.rawPayload) + '"');
      const block = await verify(source, docx, relation.pdf_revision_id, 'Cobalt Library', 'office-pdf-1');
      const retry = await request('/jobs', 202, owner, { kind: 'parse', document_id: source.id, revision_id: source.revision_id });
      const again = await waitForJob(retry.json().id);
      assert.equal(again.fingerprint, result.fingerprint);
      assert.deepEqual(await derived(), relation);
      const reindexed = await verify(source, docx, relation.pdf_revision_id, 'Cobalt Library', 'office-pdf-1');
      assert.deepEqual(reindexed, block);
    });
    await t.test('image-only PDF has no native hits and becomes searchable with real OCR word rectangles', async () => {
      const pdf = await scan(), source = await upload('scan.pdf', pdf);
      const plain = await waitForJob(source.job_id);
      assert.equal(plain.block_count, 0);
      const empty = await json('/documents/' + source.id + '/blocks?revision_id=' + source.revision_id);
      assert.equal(empty.index.fingerprint, plain.fingerprint);
      assert.deepEqual(empty.items, []);
      assert.deepEqual((await json('/search?mode=fulltext&q=Silver%20Forest')).items, []);
      const ocr = await request('/jobs', 202, owner,
        { kind: 'parse', document_id: source.id, revision_id: source.revision_id, payload: { parser: 'ocr' } });
      const result = await waitForJob(ocr.json().id);
      await request('/jobs/' + ocr.json().id, 404, outsider);
      assert.ok(result.block_count > 0 && result.fingerprint !== plain.fingerprint);
      const block = await verify(source, pdf, source.revision_id, 'Silver Forest', 'tesseract-tsv-1');
      assert.ok(block.locator.rects.length >= 2);
      const [left, top] = block.locator.rects[0]!;
      assert.ok(left! > 0.05 && left! < 0.15 && top! > 0.4 && top! < 0.53);
    });
    assert.deepEqual(await readdir(join(directory, 'tool-work')), []);
  } finally {
    try { await stop?.(); } finally { await app.close(); closeProcessingWorker(); }
  }
});
