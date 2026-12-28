// Exercise the public fixtures without Poppler, network, Git history or service credentials.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ensureCorpus, corpusManifest } from './processing-corpus.mjs';
import { epubExpectation } from './benchmark-processing-matrix.corpus.mjs';
import { benchmarkReference } from './benchmark-reference.mjs';

test('offline corpus generation is repeatable and rejects a modified cache', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ferae-corpus-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = { local: true, directory };
  await assert.rejects(ensureCorpus({ ...options, fetchMissing: true }), /never use the network/);
  const entries = await ensureCorpus(options);
  assert.deepEqual(entries.map(entry => entry.format), ['markdown', 'epub', 'pdf']);
  for (const { file, bytes, sha256 } of entries) {
    const data = await readFile(join(directory, file));
    assert.equal(data.length, bytes);
    assert.equal(createHash('sha256').update(data).digest('hex'), sha256);
  }
  assert.deepEqual(await ensureCorpus(options), entries);
  const path = join(directory, entries[1].file);
  const altered = await readFile(path);
  altered[0] ^= 1;
  await writeFile(path, altered);
  await assert.rejects(ensureCorpus(options), /SHA-256 mismatch/);
  assert.deepEqual(await readFile(path), altered);
  await assert.rejects(ensureCorpus({ directory }), /Missing .*--fetch/);
});

test('matrix selects only the matching pinned EPUB expectation', () => {
  for (const [entries, blocks, ranges] of [[corpusManifest.local, 1, 4], [corpusManifest.entries, 99, 830]]) {
    const entry = entries.find(item => item.format === 'epub');
    const expected = epubExpectation(entry.sha256);
    assert.equal(expected.block_count, blocks);
    assert.equal(expected.range_count, ranges);
    assert.match(expected.blocks, /^[a-f0-9]{64}$/);
    assert.match(expected.structure, /^[a-f0-9]{64}$/);
  }
  assert.throws(() => epubExpectation('0'.repeat(64)), /Missing pinned EPUB/);
});

test('benchmarks only load an optional reference from an explicit checkout root', async () => {
  assert.equal(await benchmarkReference(), null);
  await assert.rejects(benchmarkReference(''), /trusted checkout directory/);
  await assert.rejects(benchmarkReference('scripts'), /root of a Git checkout/);
});
