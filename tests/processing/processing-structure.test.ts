import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { ProcessingWorker, closeProcessingWorker } from '../../server/processing/client.js';
import { createUtf16Pool } from '../../server/processing/artifacts.js';
import { bindSourceStructure } from '../../server/processing/structure.js';
import { bindStructure, type StructureRange } from '../../server/research/structure.js';
import { parseSource } from '../../server/research/sources.js';
import { blockId } from '../../server/research/text.js';
import type { SourceBlock } from '../../server/research/types.js';

const enabled = process.env.FERAE_RUST_TESTS === '1';
const binary = resolve(process.env.FERAE_PROCESSING_WORKER ?? 'target/debug/ferae-processing-worker');
const revision = '00000000-0000-4000-8000-000000000001';
function sourceBlocks(text: string, filename = 'book.md'): SourceBlock[] {
  return parseSource(text, filename, 'markdown').map((block, ordinal) => ({ ...block, id: blockId(revision, ordinal, block.text), document_id: revision, revision_id: revision, ordinal,
    content_hash: createHash('sha256').update(block.text).digest('hex'), title: 'Book' }));
}
function range(text: string, key = 'root', parent: string | null = null, start = 0, end = text.length, path = 'book.md'): StructureRange {
  return { key, parent, kind: 'paragraph', title: key, depth: 0, locator: { type: 'markdown', path, start, end, quote: text.slice(start, end) } };
}

test('artifact structure transport preserves source bindings without JSON expansion limits', { skip: !enabled, timeout: 240_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-structure-artifacts-'));
  const other = await mkdtemp(join(tmpdir(), 'ferae-structure-outside-'));
  const saved = Object.fromEntries(['FERAE_PROCESSING_ROOT', 'FERAE_PROCESSING_WORKER', 'FERAE_STRUCTURE_PROCESSOR'].map(key => [key, process.env[key]]));
  Object.assign(process.env, { FERAE_PROCESSING_ROOT: root, FERAE_PROCESSING_WORKER: binary, FERAE_STRUCTURE_PROCESSOR: 'rust' });
  const worker = new ProcessingWorker(root, binary);
  try {
    await t.test('metadata, quotes and sliced surrogate pairs preserve exact UTF-16 and ordering', async () => {
      const text = '\ufeffA\ud800😀\udfff\r\n  B\u0085 C'; const path = '位置\udfff.md';
      const blocks = sourceBlocks(text, path); const at = text.indexOf('😀');
      const ranges = [range(text, 'key\ud800', null, 0, text.length, path), range(text, 'key\udfff', 'key\ud800', at + 1, at + 2, path), range(text, 'empty', null, 3, 3, path)];
      assert.equal(JSON.stringify(await bindSourceStructure(revision, ranges, blocks)), JSON.stringify(bindStructure(revision, ranges, blocks)));
      await assert.rejects(bindSourceStructure(revision, ranges, blocks.map(block => ({ ...block, locator: { ...block.locator, path: '位置\ud800.md' } }))), { statusCode: 409, code: 'structure_source_mismatch' }, 'different lone surrogates must remain distinct groups');
    });
    await t.test('whitespace gaps and mismatched overlapping quotes keep legacy behavior', async () => {
      const text = 'A \ufeff\tB';
      const original = sourceBlocks(text)[0]!;
      const blocks = [{ ...original, id: 'first', text: 'A', locator: { ...original.locator, start: 0, end: 1, quote: 'A' } },
        { ...original, id: 'last', text: 'B', locator: { ...original.locator, start: 4, end: 5, quote: 'B' } }];
      const ranges = [range(text), { ...range(text, 'child', 'root'), locator: { ...range(text).locator, quote: 'A\t \ufeffB' } }];
      assert.deepEqual(await bindSourceStructure(revision, ranges, blocks), bindStructure(revision, ranges, blocks));
      for (const incompatible of [blocks.map(block => ({ ...block, text: block.text === 'A' ? 'C' : block.text })), blocks.slice(0, 1)]) {
        assert.throws(() => bindStructure(revision, ranges, incompatible), { statusCode: 409, code: 'structure_source_mismatch' });
        await assert.rejects(bindSourceStructure(revision, ranges, incompatible), { statusCode: 409, code: 'structure_source_mismatch' });
      }
      const nonWhitespace = [range('A\u0085  B')];
      assert.throws(() => bindStructure(revision, nonWhitespace, blocks), { statusCode: 409, code: 'structure_source_mismatch' });
      await assert.rejects(bindSourceStructure(revision, nonWhitespace, blocks), { statusCode: 409, code: 'structure_source_mismatch' });
    });
    await t.test('nested shared quotes that previously exceeded 256 MiB stay compatible', async () => {
      const text = '中'.repeat(1024 * 1024); const blocks = sourceBlocks(text);
      const ranges = Array.from({ length: 64 }, (_, index) => range(text, `node-${index}`, index ? `node-${index - 1}` : null));
      // Each old numeric UTF-16 unit needed five digits plus its comma. This
      // valid 1 MiB source exceeded the old manifest cap without constructing
      // the obsolete hundreds-of-megabytes JSON fixture in the test itself.
      assert.ok(ranges.length * text.length * 6 > 256 * 1024 * 1024);
      const expected = bindStructure(revision, ranges, blocks);
      assert.equal(JSON.stringify(await bindSourceStructure(revision, ranges, blocks)), JSON.stringify(expected));
    });
    await t.test('one chapter can reference the full 100,000-block boundary beyond one wire frame', async () => {
      const count = 100_000; const text = '中'.repeat(count); const seed = sourceBlocks('中')[0]!;
      const blocks = Array.from({ length: count }, (_, ordinal) => ({ ...seed, id: blockId(revision, ordinal, seed.text), ordinal,
        locator: { ...seed.locator, start: ordinal, end: ordinal + 1 } }));
      const ranges = [range(text)];
      const actual = await bindSourceStructure(revision, ranges, blocks);
      assert.equal(actual[0]!.block_spans.length, count);
      assert.ok(Buffer.byteLength(JSON.stringify(actual[0]!.block_spans)) > 1024 * 1024, 'logical node exceeds the protocol frame size');
      assert.deepEqual(actual, bindStructure(revision, ranges, blocks));
    });
    await t.test('depth memoization matches legacy input-order and uncached recursion limits', async () => {
      const blocks = sourceBlocks('A');
      const chain = (count: number) => Array.from({ length: count }, (_, index) => range('A', `node-${index}`, index ? `node-${index - 1}` : null));
      for (const count of [101, 250]) {
        const ranges = chain(count);
        const expected = bindStructure(revision, ranges, blocks);
        assert.equal(expected.at(-1)!.depth, count - 1);
        assert.deepEqual(await bindSourceStructure(revision, ranges, blocks), expected);
      }
      const reverse = chain(101).reverse();
      assert.throws(() => bindStructure(revision, reverse, blocks), { code: 'structure_hierarchy' });
      await assert.rejects(bindSourceStructure(revision, reverse, blocks), { code: 'structure_hierarchy' });
      const cached = chain(101); const reordered = [cached[0]!, ...cached.slice(1).reverse()];
      assert.deepEqual(await bindSourceStructure(revision, reordered, blocks), bindStructure(revision, reordered, blocks), 'cached parent wins before the 100-uncached guard');
      const emptyParent = [range('A', '', ''), range('A', 'child', '')];
      assert.deepEqual(await bindSourceStructure(revision, emptyParent, blocks), bindStructure(revision, emptyParent, blocks));
      const cyclic = [range('A', 'root', 'root')];
      assert.throws(() => bindStructure(revision, cyclic, []), { statusCode: 409, code: 'structure_source_mismatch' });
      await assert.rejects(bindSourceStructure(revision, cyclic, []), { statusCode: 409, code: 'structure_source_mismatch' });
    });
    await t.test('duplicate anchors and cyclic hierarchies retain explicit failures', async () => {
      const blocks = sourceBlocks('content');
      await assert.rejects(bindSourceStructure(revision, [range('content'), range('content')], blocks), { code: 'structure_duplicate_anchor' });
      await assert.rejects(bindSourceStructure(revision, [range('content', 'root', 'root')], blocks), { code: 'structure_hierarchy' });
    });
    await t.test('corrupt, missing, escaped and invalid referenced inputs never publish', async () => {
      for (const scenario of ['corrupt', 'truncated', 'missing', 'escaped', 'odd', 'outside', 'wrong_length'] as const) {
        const expected = { corrupt: 'source_changed', truncated: 'input_limit', missing: 'input_unavailable', escaped: 'input_scope', odd: 'input_limit', outside: 'input_limit', wrong_length: 'structure_source_mismatch' }[scenario];
        await assert.rejects(worker.runPrepared('bind_structure_artifacts_v1', async directory => {
          const pool = await createUtf16Pool(scenario === 'escaped' ? other : directory, `${scenario}.utf16`);
          try {
            const text = await pool.append('AB'); const key = await pool.append('root'); const group = await pool.append('markdown:book.md'); const id = await pool.append('block');
            const strings = await pool.finish();
            const quote = { ...text };
            if (scenario === 'corrupt') await writeFile(strings.path, Buffer.alloc(strings.bytes));
            if (scenario === 'truncated') await writeFile(strings.path, Buffer.from([0]));
            if (scenario === 'missing') await rm(strings.path);
            if (scenario === 'odd') quote.offset = 1;
            if (scenario === 'outside') quote.offset = strings.bytes;
            if (scenario === 'wrong_length') quote.length = 1;
            return Buffer.from(JSON.stringify({ strings, ranges: [{ key, parent: null, group, start: 0, end: 2, quote }], blocks: [{ id, group, start: 0, end: 2, text }] }));
          } finally { await pool.close(); }
        }, async results => results), { code: expected }, scenario);
      }
      assert.deepEqual((await readdir(root)).filter(name => name.startsWith('.processing-')), [], 'failed attempt artifacts are cleaned');
      assert.deepEqual(await bindSourceStructure(revision, [range('valid')], sourceBlocks('valid')), bindStructure(revision, [range('valid')], sourceBlocks('valid')));
    });
  } finally {
    worker.close(); closeProcessingWorker();
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(root, { recursive: true, force: true }); await rm(other, { recursive: true, force: true });
  }
});
