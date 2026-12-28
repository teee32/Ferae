import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { pdfFixture, epubFixture } from '../support/fixtures.mjs';
import { parsePdf } from '../../server/research/pdf-parser.js';
import { parseEpub } from '../../server/research/epub-parser.js';
import { parseRevision } from '../../server/research/parsers.js';
import { parseDoclingDocument, parseWithDocling } from '../../server/research/docling.js';
import { parseSource, readArchive, safeArchivePath, updateSourceArchive } from '../../server/research/sources.js';
import { normalizeSearch, prepareSearchText, splitText, tokenize } from '../../server/research/text.js';
import { answerPrompt, citedEvidence, parseModelJson, summarySchema } from '../../server/research/model-output.js';
import type { SourceBlock } from '../../server/research/types.js';
import { selectedSourceBlocks } from '../../server/research/selection.js';

test('PDF extraction retains physical page and normalized rectangles using the real PDF.js engine', async () => {
  const blocks = await parsePdf(pdfFixture());
  assert.match(blocks[0]!.text, /Gas turbine research/u);
  assert.match(blocks[0]!.text, /Thermal efficiency/u);
  assert.equal(blocks[0]!.locator.page, 1);
  assert.equal(blocks[0]!.locator.quote, blocks[0]!.text);
  assert.equal(blocks[0]!.locator.rects!.length, 2);
  for (const rectangle of blocks[0]!.locator.rects!) {
    assert.equal(rectangle.length, 4);
    assert.ok(rectangle.every((number) => number >= 0 && number <= 1));
    assert.ok(rectangle[2]! > 0 && rectangle[3]! > 0);
  }
});

test('EPUB spine extraction emits a native CFI and excludes head metadata from evidence', () => {
  const blocks = parseEpub(epubFixture());
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]!.locator.href, 'OEBPS/chapter.xhtml');
  assert.equal(blocks[0]!.locator.cfi, 'epubcfi(/6/2!/4/2/1:0)');
  assert.equal(blocks[0]!.text.match(/Gas turbine handbook/gu)!.length, 1);
  assert.match(blocks[0]!.text, /Blade cooling protects turbine materials/u);
});

test('EPUB parsing rejects missing spine references instead of publishing a partial index', () => {
  const original = unzipSync(epubFixture());
  const packageText = new TextDecoder().decode(original['OEBPS/content.opf']);
  for (const content of [
    packageText.replace('<itemref idref="chapter"/>', ''),
    packageText.replace('idref="chapter"', 'idref="missing"'),
    packageText.replace('</manifest>', '<item id="missing" href="missing.xhtml" media-type="application/xhtml+xml"/></manifest>')
      .replace('</spine>', '<itemref idref="missing"/></spine>'),
  ]) {
    assert.throws(() => parseEpub(zipSync({ ...original, 'OEBPS/content.opf': strToU8(content) })), /EPUB/u);
  }
  const missingChapter = { ...original };
  delete missingChapter['OEBPS/chapter.xhtml'];
  assert.throws(() => parseEpub(zipSync(missingChapter)), /EPUB/u);
});

test('accepted uppercase TeX filenames retain source text and revision locators', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ferae-tex-case-'));
  const source = '\\documentclass{article}\n\\begin{document}\nSource text\n\\end{document}';
  try {
    for (const filename of ['MAIN.TEX', 'project.ZIP']) {
      const storage = path.join(directory, filename);
      await writeFile(storage, filename.endsWith('.ZIP') ? zipSync({ 'chapters/MAIN.TeX': strToU8(source) }) : source);
      const revisionId = randomUUID();
      const result = await parseRevision({ id: revisionId, document_id: randomUUID(), hash: 'fixture', filename, mime: 'text/x-tex', storage_path: storage, byte_size: String((await stat(storage)).size), parse_status: 'queued', format: 'latex', current_revision_id: revisionId });
      assert.equal(result.blocks.length, 1);
      assert.equal(result.blocks[0]!.text, source);
      assert.equal(result.blocks[0]!.locator.type, 'tex');
      assert.equal(result.blocks[0]!.locator.revision_id, revisionId);
      assert.match(result.blocks[0]!.locator.path!, /MAIN\.(TEX|TeX)$/u);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('source locators retain exact UTF-16 offsets and line positions across CJK, CRLF and chunk boundaries', () => {
  const source = `\r\n# 燃气轮机\r\n${'热效率与冷却研究。'.repeat(700)}\n\n尾声🙂`;
  const blocks = parseSource(source, '论文/main.md', 'markdown');
  assert.ok(blocks.length > 2);
  for (const block of blocks) {
    assert.equal(source.slice(block.locator.start, block.locator.end), block.text);
    assert.equal(source.slice(0, block.locator.start).split('\n').length, block.locator.start_line);
    assert.equal(block.locator.path, '论文/main.md');
  }
  assert.equal(tokenize('燃气轮机 热效率').join(''), '燃气轮机热效率');
  assert.equal(normalizeSearch('ＡＢＣ　叶片'), 'abc 叶片');
});

test('index and query fields match the existing Unicode word segmentation', () => {
  const reference = new Intl.Segmenter('zh', { granularity: 'word' });
  for (const text of ['', '　\t ', '中文★℃  ＡＢＣ\r\n叶片', 'e\u0301 İ Σς 🧑🏽‍🔬', 'R1 in out 1k\nC1 out 0 1u', 'data中文，'.repeat(500)]) {
    const normalized = normalizeSearch(text);
    const expected = [...reference.segment(normalized)].filter((v) => v.isWordLike).map((v) => v.segment);
    assert.deepEqual(tokenize(text), expected);
    assert.deepEqual(prepareSearchText(text), { normalized, terms: expected.join(' ') });
  }
});

test('source line positions include skipped whitespace across many chunks', () => {
  const source = `\n\n${('A line\r\n\n' + 'Text '.repeat(450) + '\n\n\n').repeat(30)}\n`;
  const blocks = parseSource(source, 'lines.md', 'markdown');
  assert.ok(blocks.length > 30);
  for (const block of blocks) {
    assert.equal(source.slice(block.locator.start, block.locator.end), block.text);
    assert.equal(block.locator.start_line, source.slice(0, block.locator.start).split('\n').length);
    assert.equal(block.locator.end_line, source.slice(0, block.locator.end).split('\n').length);
  }
});

test('bounded splitting preserves punctuation boundaries and exact source offsets', () => {
  for (const boundary of ['\n', '。', '. ']) {
    for (const offset of [5, 6, 9, 10, 11]) {
      const source = 'a'.repeat(offset) + boundary + 'b'.repeat(20);
      const blocks = splitText(source, 10);
      const firstEnd = offset > 5 && offset <= 10 ? offset + 1 : 10;
      assert.equal(blocks[0]!.text, source.slice(0, firstEnd).trim());
      for (const block of blocks) assert.equal(source.slice(block.start, block.end), block.text);
      assert.equal(blocks.map(block => block.text).join('').replace(/\s/gu, ''), source.replace(/\s/gu, ''));
    }
  }
});

test('ZIP traversal and oversized entries fail before extraction; edits preserve binary resources', () => {
  for (const name of ['../secret', 'a/../../secret', '/etc/passwd', 'C:/boot', 'a\\secret']) assert.throws(() => safeArchivePath(name));
  assert.throws(() => readArchive(zipSync({ '../escape.tex': strToU8('x') })), /路径|目录/u);
  assert.throws(() => readArchive(zipSync({ 'big.tex': strToU8('x'.repeat(1000)) }), 100), /超过限制/u);
  const picture = Uint8Array.from([0, 255, 20, 3]);
  const updated = readArchive(updateSourceArchive({ 'main.tex': strToU8('original'), 'figures/plot.png': picture }, 'main.tex', 'changed'));
  assert.equal(new TextDecoder().decode(updated['main.tex']), 'changed');
  assert.deepEqual(updated['figures/plot.png'], picture);
  assert.throws(() => updateSourceArchive(updated, 'figures/plot.png', 'overwrite'), /文本源码/u);
  assert.throws(() => updateSourceArchive(updated, 'missing.tex', 'new'), /找不到/u);
});

test('Docling keeps original coordinate origin and refuses text without physical provenance', () => {
  const blocks = parseDoclingDocument({ pages: { '2': { size: { width: 200, height: 400 } } }, texts: [{ text: '扫描的证据', prov: [{ page_no: 2, bbox: { l: 20, r: 80, t: 360, b: 320, coord_origin: 'BOTTOMLEFT' } }] }] });
  assert.equal(blocks[0]!.locator.page, 2);
  assert.deepEqual(blocks[0]!.locator.rects, [[0.1, 0.1, 0.3, 0.1]]);
  assert.throws(() => parseDoclingDocument({ pages: {}, texts: [{ text: 'unlocated' }] }), /坐标|定位/u);
});

test('Docling HTTP adapter uses the official multipart and X-Api-Key protocol', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ferae-docling-')); const filename = path.join(directory, 'fixture.pdf'); await writeFile(filename, pdfFixture());
  let captured = ''; let key: string | undefined;
  const service = createServer(async (request, response) => {
    key = request.headers['x-api-key'] as string | undefined;
    const chunks: Uint8Array[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk)); captured = Buffer.concat(chunks).toString();
    assert.equal(request.url, '/v1/convert/file'); response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ status: 'success', document: { filename: 'fixture.pdf', json_content: { pages: { '1': { size: { width: 200, height: 400 } } }, texts: [{ text: 'Located OCR fixture', prov: [{ page_no: 1, charspan: [0, 19], bbox: { l: 20, r: 100, t: 10, b: 40, coord_origin: 'TOPLEFT' } }] }] } } }));
  });
  await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve)); const address = service.address(); assert.ok(address && typeof address !== 'string');
  const before = [process.env.DOCLING_SERVICE_URL, process.env.DOCLING_SERVICE_TOKEN, process.env.DOCLING_SERVICE_TOKEN_FILE];
  process.env.DOCLING_SERVICE_URL = `http://127.0.0.1:${address.port}`; process.env.DOCLING_SERVICE_TOKEN = 'test-docling-key'; delete process.env.DOCLING_SERVICE_TOKEN_FILE;
  try {
    const revisionId = randomUUID();
    const blocks = await parseWithDocling({ id: revisionId, document_id: randomUUID(), hash: 'fixture', filename: 'fixture.pdf', mime: 'application/pdf', storage_path: filename, byte_size: String((await stat(filename)).size), parse_status: 'queued', format: 'pdf', current_revision_id: revisionId });
    assert.equal(blocks[0]!.locator.revision_id, revisionId); assert.equal(key, 'test-docling-key');
    for (const field of ['files', 'to_formats', 'target_type', 'do_ocr', 'do_table_structure']) assert.ok(captured.includes(`name="${field}"`));
    assert.match(captured, /inbody/u); assert.match(captured, /application\/pdf/u);
  } finally {
    for (const [index, name] of ['DOCLING_SERVICE_URL','DOCLING_SERVICE_TOKEN','DOCLING_SERVICE_TOKEN_FILE'].entries()) { if (before[index] === undefined) delete process.env[name]; else process.env[name] = before[index]; }
    await new Promise<void>((resolve, reject) => service.close((error) => error ? reject(error) : resolve())); await rm(directory, { recursive: true, force: true });
  }
});

test('model output cannot invent source IDs or publish uncited synthetic fallback text', () => {
  const block: SourceBlock = { id: randomUUID(), document_id: randomUUID(), revision_id: randomUUID(), ordinal: 0, content_hash: 'fixture', text: '真实原文', heading: '证据', locator: { type: 'markdown', start_line: 1, end_line: 1, quote: '真实原文' } };
  const prompt = answerPrompt('原文是什么？', [block]);
  assert.match(prompt, /逐字复制本轮检索证据的 id/u);
  assert.deepEqual(JSON.parse(prompt.split('检索证据：').at(-1)!), [
    { id: block.id, document_id: block.document_id, heading: block.heading, text: block.text },
  ]);
  assert.throws(() => citedEvidence({ source_block_ids: [block.document_id] }, [block]), /未提供/u);
  assert.throws(() => parseModelJson('not JSON', summarySchema), /结构化/u);
  assert.throws(() => parseModelJson('{"summary":"uncited"}', summarySchema), /引用/u);
  assert.throws(() => citedEvidence({ source_block_ids: [randomUUID()] }, [block]), /未提供/u);
  const output = parseModelJson(JSON.stringify({ summary: '结论', source_block_ids: [block.id] }), summarySchema);
  const evidence = citedEvidence(output, [block]);
  assert.equal(evidence[0]!.revision_id, block.revision_id);
  assert.equal(evidence[0]!.quote, '真实原文');
  assert.deepEqual(evidence[0]!.locator, block.locator);
});

test('browser selection can span consecutive blocks with collapsed whitespace without adding unseen text', () => {
  const blocks: SourceBlock[] = ['Before first\n  selected', 'second\tselected after'].map((text, ordinal) => ({ id: randomUUID(), document_id: randomUUID(), revision_id: randomUUID(), ordinal, content_hash: 'test', text, heading: '', locator: { type: 'pdf', page: 1, quote: text } }));
  const selected = selectedSourceBlocks(blocks, 'first selected second selected');
  assert.deepEqual(selected.map((block) => block.text), ['first\n  selected', 'second\tselected']);
  assert.deepEqual(selected.map((block) => block.id), blocks.map((block) => block.id));
  assert.throws(() => selectedSourceBlocks(blocks, 'invented selection'), /不匹配/u);
  assert.throws(() => selectedSourceBlocks([{ ...blocks[0]!, ordinal: 0 }, { ...blocks[1]!, ordinal: 2 }], 'selected second'), /跨越/u);
});
