import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { zipSync, unzipSync, strToU8 } from 'fflate';
import { withProcessingContext, processingPlan, selectedProcessor } from '../../server/processing/context.js';
import { ProcessingWorker, closeProcessingWorker } from '../../server/processing/client.js';
import { readArtifactRows } from '../../server/processing/artifacts.js';
import { splitSource } from '../../server/processing/text.js';
import { parseEpubFile } from '../../server/processing/epub.js';
import { bindSourceStructure } from '../../server/processing/structure.js';
import { splitText, blockId } from '../../server/research/text.js';
import { parseSource } from '../../server/research/sources.js';
import { bindStructure, markdownStructure, type StructureRange } from '../../server/research/structure.js';
import { parseEpub } from '../../server/research/epub-parser.js';
// @ts-expect-error Runtime fixture helper.
import { epubFixture } from '../support/fixtures.mjs';
const enabled = process.env.FERAE_RUST_TESTS === '1';
const binary = resolve(process.env.FERAE_PROCESSING_WORKER ?? 'target/debug/ferae-processing-worker');
const hash = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

test('native processing preserves evidence and isolates failed/cancelled attempts', { skip: !enabled, timeout: 120_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-native-test-'));
  const saved = Object.fromEntries(['FERAE_PROCESSING_ROOT', 'FERAE_PROCESSING_WORKER', 'FERAE_TEXT_PROCESSOR', 'FERAE_STRUCTURE_PROCESSOR', 'FERAE_EPUB_PROCESSOR'].map(k => [k, process.env[k]]));
  Object.assign(process.env, { FERAE_PROCESSING_ROOT: root, FERAE_PROCESSING_WORKER: binary, FERAE_TEXT_PROCESSOR: 'rust', FERAE_STRUCTURE_PROCESSOR: 'rust', FERAE_EPUB_PROCESSOR: 'rust' });
  const worker = new ProcessingWorker(root, binary);
  try {
    await t.test('UTF-16 and ECMAScript whitespace remain byte-for-byte equivalent', async () => {
      for (const text of ['\ufeff\u0085中文\r\n😀', 'x'.repeat(1799) + '😀' + 'z'.repeat(1800), 'a'.repeat(1200) + '。\r\n' + '正文 '.repeat(5000), 'a'.repeat(1800) + '. end', '\ud800alpha\udfff']) assert.equal(JSON.stringify(await splitSource(text)), JSON.stringify(splitText(text)));
    });
    await t.test('EPUB navigation, entities and large streamed ranges preserve legacy output', async () => {
      const original = epubFixture();
      const files = unzipSync(original);
      const chapter = Object.keys(files).find(k => k.endsWith('.xhtml') && k.includes('chapter')) ?? Object.keys(files).find(k => k.endsWith('.xhtml'))!;
      files[chapter] = strToU8('<html xmlns="http://www.w3.org/1999/xhtml"><head><title>\ufeff标题\ufeff</title></head><body><h1>章节 &amp; A</h1><p id="p">中文 &#x1F600; &nbsp; &amp;amp;\r\n' + '长章节和😀 '.repeat(30_000) + '</p></body></html>');
      const relative = unzipSync(original);
      for (const name of Object.keys(relative).filter(name => name.endsWith('.opf') || name.endsWith('nav.xhtml'))) relative[name] = strToU8(new TextDecoder().decode(relative[name]).replaceAll('chapter.xhtml', '../OEBPS/chapter.xhtml'));
      const latin = unzipSync(original); latin['OEBPS/chapXer.xhtml'] = latin['OEBPS/chapter.xhtml']!; delete latin['OEBPS/chapter.xhtml'];
      for (const name of Object.keys(latin).filter(name => name.endsWith('.opf') || name.endsWith('nav.xhtml'))) latin[name] = strToU8(new TextDecoder().decode(latin[name]).replaceAll('chapter.xhtml', 'chapéer.xhtml'));
      const latinBytes = Buffer.from(zipSync(latin)); const marker = Buffer.from('chapXer.xhtml');
      for (let offset = latinBytes.indexOf(marker); offset !== -1; offset = latinBytes.indexOf(marker, offset + marker.length)) latinBytes[offset + 4] = 0xe9;
      const surrogate = unzipSync(original); surrogate[chapter] = strToU8('<html><head><title>Boundary</title></head><body><p>' + 'x'.repeat(1799) + '😀' + 'y'.repeat(1800) + '</p></body></html>');
      for (const [i, bytes] of [original, zipSync(files), zipSync(relative), latinBytes, zipSync(surrogate)].entries()) {
        const path = join(root, `test-${i}.epub`); await writeFile(path, bytes);
        const before: StructureRange[] = []; const after: StructureRange[] = [];
        const actual = await parseEpubFile(path, undefined, after); const expected = parseEpub(bytes, before);
        assert.equal(hash(Buffer.from(JSON.stringify(actual))), hash(Buffer.from(JSON.stringify(expected))), 'EPUB block fingerprint');
        assert.deepEqual(actual, expected);
        assert.equal(JSON.stringify(await parseEpubFile(path)), JSON.stringify(parseEpub(bytes)), 'text-only EPUB preserves exact fingerprint');
        assert.equal(hash(Buffer.from(JSON.stringify(after))), hash(Buffer.from(JSON.stringify(before))), 'EPUB structure fingerprint');
        assert.deepEqual(after, before);
      }
    });
    await t.test('compact EPUB artifacts retain a shared heading that formerly exceeded the 128 MiB wire budget', async () => {
      const files = unzipSync(epubFixture());
      const chapter = Object.keys(files).find(name => name.endsWith('chapter.xhtml'))!;
      const heading = 'H'.repeat(7 * 1024 * 1024);
      files[chapter] = strToU8('<html><head><title>' + heading + '</title></head><body><p>' + 'x'.repeat(36_000) + '</p></body></html>');
      const bytes = zipSync(files); const path = join(root, 'shared-heading.epub'); await writeFile(path, bytes);
      const expected = parseEpub(bytes); const actual = await parseEpubFile(path);
      assert.equal(actual.length, 20); assert.ok(actual.length * Buffer.byteLength(heading) > 128 * 1024 * 1024);
      assert.deepEqual(actual, expected);
      assert.equal((await (await import('node:fs/promises')).readdir(root)).filter(name => name.startsWith('.processing-')).length, 0);
    });
    await t.test('nested EPUB ranges reuse verified chapter slices instead of amplifying artifact storage', async () => {
      const files = unzipSync(epubFixture()); const chapter = Object.keys(files).find(name => name.endsWith('chapter.xhtml'))!;
      files[chapter] = strToU8('<html><head><title>Nested</title></head><body>' + '<p>'.repeat(64) + '正文'.repeat(512 * 1024) + '</p>'.repeat(64) + '</body></html>');
      const bytes = zipSync(files); const path = join(root, 'nested-ranges.epub'); await writeFile(path, bytes);
      const before: StructureRange[] = []; const after: StructureRange[] = [];
      const expected = parseEpub(bytes, before); const actual = await parseEpubFile(path, undefined, after);
      assert.deepEqual(actual, expected); assert.deepEqual(after, before);
      await worker.runPrepared('epub_artifacts_v1', async () => Buffer.from(JSON.stringify({ path, sha256: hash(bytes), capture_structure: true })), async (results, directory) => {
        const manifest = results[0] as { strings: { bytes: number } };
        assert.ok(manifest.strings.bytes < 4 * 1024 * 1024, 'chapter and nested quotes share one UTF-16 pool');
        let rows = 0; for await (const row of readArtifactRows(results, directory, { maxRecords: 200_000, maxRowBytes: 64 * 1024 })) { assert.ok(row); rows++; }
        assert.equal(rows, before.length + expected.length);
      });
    });
    await t.test('UTF-16 transport accepts a valid source whose encoding exceeds 256 MiB', async () => {
      const text = 'x'.repeat(150 * 1024 * 1024);
      const expected = splitText(text); assert.ok(expected.length < 100_000);
      const actual = await splitSource(text); assert.equal(actual.length, expected.length);
      for (let i = 0; i < actual.length; i++) assert.deepEqual(actual[i], expected[i]);
    });
    await t.test('pinned EPUB revisions reject a valid same-size replacement instead of blessing its new hash', async () => {
      const files = unzipSync(epubFixture());
      const before = zipSync(files, { level: 0 });
      const chapter = Object.keys(files).find(name => name.endsWith('chapter.xhtml'))!;
      files[chapter] = strToU8(new TextDecoder().decode(files[chapter]).replaceAll('Gas turbine', 'Gas TURBINE'));
      const after = zipSync(files, { level: 0 });
      assert.equal(after.length, before.length); assert.notEqual(hash(after), hash(before));
      const path = join(root, 'changed.epub'); await writeFile(path, before);
      const pinned = hash(before);
      assert.equal(JSON.stringify(await withProcessingContext(3, pinned, () => parseEpubFile(path))), JSON.stringify(parseEpub(before)));
      await writeFile(path, after);
      await assert.rejects(withProcessingContext(4, pinned, () => parseEpubFile(path)), { code: 'source_changed' });
      // Direct processor fixtures have no authoritative revision and still work.
      assert.equal(JSON.stringify(await parseEpubFile(path)), JSON.stringify(parseEpub(after)));
      const structureOnly = processingPlan(); structureOnly.processors.epub = 'legacy';
      await assert.rejects(withProcessingContext(5, pinned, () => parseEpubFile(path, undefined, []), structureOnly), { code: 'source_changed' });
      await assert.rejects(withProcessingContext(6, 'invalid-revision-hash', () => parseEpubFile(path)), { code: 'source_fingerprint_invalid' });
    });
    await t.test('structure maps to exact existing source IDs and rejects mismatches', async () => {
      const source = '# 中文😀\r\n\r\nA paragraph.\r\n\r\n## Two\r\n\r\nLast paragraph.';
      const revision = '00000000-0000-4000-8000-000000000001';
      const blocks = parseSource(source, 'book.md', 'markdown').map((b, i) => ({ ...b, id: blockId(revision, i, b.text), document_id: revision, revision_id: revision, ordinal: i, content_hash: hash(Buffer.from(b.text)), title: 'Book' }));
      const ranges = markdownStructure(source, 'book.md');
      assert.equal(JSON.stringify(await bindSourceStructure(revision, ranges, blocks)), JSON.stringify(bindStructure(revision, ranges, blocks)));
      await assert.rejects(bindSourceStructure(revision, ranges, blocks.map(b => ({ ...b, text: b.text.replace('paragraph', 'PARAGRAPH') }))));
    });
    await t.test('assembly checks every chunk and removes only its own failed output', async () => {
      const bytes = Buffer.from('中文 file'); const chunk = join(root, 'chunk'); await writeFile(chunk, bytes);
      const output = join(root, 'assembled');
      const input = { chunks: [{ path: chunk, bytes: bytes.length, sha256: hash(bytes) }], output, bytes: bytes.length, sha256: hash(bytes) };
      const result = await worker.run('assemble', Buffer.from(JSON.stringify(input)));
      assert.equal((result[0] as { sha256: string }).sha256, hash(bytes)); assert.deepEqual(await readFile(output), bytes);
      await assert.rejects(worker.run('assemble', Buffer.from(JSON.stringify(input)))); assert.deepEqual(await readFile(output), bytes);
      await assert.rejects(worker.run('assemble', Buffer.from(JSON.stringify({ ...input, output: join(root, 'bad'), sha256: '0'.repeat(64) }))));
      await assert.rejects(stat(join(root, 'bad')));
      await assert.rejects(worker.run('assemble', Buffer.from(JSON.stringify({ ...input, output: join(root, '..', 'out-of-scope') }))));
    });
    await t.test('durable plans pin choices and reject unavailable engine versions', async () => {
      const plan = processingPlan();
      await withProcessingContext(7, 'a'.repeat(64), async () => {
        process.env.FERAE_TEXT_PROCESSOR = 'legacy';
        assert.equal(selectedProcessor('text'), 'rust');
        assert.deepEqual((await worker.run('split_utf16', Buffer.from('hello', 'utf16le'))).flat(), [{ start: 0, end: 5 }]);
      }, plan);
      assert.throws(() => withProcessingContext(1, 'a'.repeat(64), async () => undefined, { ...plan, engine: 'incompatible' }));
      process.env.FERAE_TEXT_PROCESSOR = 'rust';
    });
    await t.test('worker crashes reject the active request and the next request restarts it', async () => {
      const request = worker.run('split_utf16', Buffer.from('x'.repeat(20_000_000), 'utf16le'));
      const rejection = assert.rejects(request);
      const timer = setTimeout(() => (worker as unknown as { child: { kill(): void } | null }).child?.kill(), 10);
      await rejection; clearTimeout(timer);
      assert.deepEqual((await worker.run('split_utf16', Buffer.from('again', 'utf16le'))).flat(), [{ start: 0, end: 5 }]);
    });
    await t.test('in-flight cancellation discards output and permits a following attempt', async () => {
      const controller = new AbortController();
      const pending = worker.run('split_utf16', Buffer.from('x'.repeat(20_000_000), 'utf16le'), controller.signal);
      const rejection = assert.rejects(pending);
      const active = () => Boolean((worker as unknown as { active: unknown }).active);
      for (let i = 0; i < 1000 && !active(); i++) await delay(2);
      assert.ok(active(), 'request reached its worker'); controller.abort(); await rejection;
      assert.deepEqual((await worker.run('split_utf16', Buffer.from('after', 'utf16le'))).flat(), [{ start: 0, end: 5 }]);
    });
    await t.test('errors do not poison the next request and cancelled requests do not publish', async () => {
      await assert.rejects(worker.run('unsupported', Buffer.from('{}')));
      assert.deepEqual((await worker.run('split_utf16', Buffer.from('hello', 'utf16le'))).flat(), [{ start: 0, end: 5 }]);
      const controller = new AbortController(); controller.abort();
      await assert.rejects(worker.run('split_utf16', Buffer.from('hello', 'utf16le'), controller.signal));
      assert.deepEqual((await worker.run('split_utf16', Buffer.from('world', 'utf16le'))).flat(), [{ start: 0, end: 5 }]);
    });
  } finally {
    worker.close(); closeProcessingWorker();
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(root, { recursive: true, force: true });
  }
});
