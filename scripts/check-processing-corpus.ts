import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureCorpus, corpusRoot, repositoryRoot } from './processing-corpus.mjs';
import { parseEpubFile } from '../server/processing/epub.js';
import { splitSource } from '../server/processing/text.js';
import { bindSourceStructure } from '../server/processing/structure.js';
import { parsePdfPage, pdfPageBlocks } from '../server/processing/pdf.js';
import { closeProcessingWorker } from '../server/processing/client.js';
import { workerExecutable } from '../server/processing/config.js';
import { processingPlan, withProcessingContext } from '../server/processing/context.js';
import { parsePageText, pageBlocks } from '../server/pdf/text.js';
import { parseEpub } from '../server/research/epub-parser.js';
import { parseSource } from '../server/research/sources.js';
import { bindStructure, markdownStructure, type StructureRange } from '../server/research/structure.js';
import { blockId, digest } from '../server/research/text.js';
import type { ParsedBlock, SourceBlock } from '../server/research/types.js';

const local = process.argv[2] === '--local';
assert.equal(process.argv.length, local ? 3 : 2, 'Use --local for the generated, offline inputs');
const entries = await ensureCorpus({ local });
process.env.FERAE_PROCESSING_ROOT = corpusRoot;
process.env.FERAE_PROCESSING_SLOTS = '1';
const plan = processingPlan();
for (const module of ['text', 'epub', 'structure', 'pdf_text'] as const) plan.processors[module] = 'rust';
const revision = 'aaaaaaaa-aaaa-5aaa-aaaa-aaaaaaaaaaaa';
const document = 'bbbbbbbb-bbbb-5bbb-abbb-bbbbbbbbbbbb';
const output = join(corpusRoot, local ? 'local-results' : 'results');
await mkdir(output, { recursive: true, mode: 0o700 });

// Independent reference for public block identity. A shared regression in
// TypeScript and Rust must not silently change existing citation targets.
function sourceBlocks(blocks: ParsedBlock[]): SourceBlock[] {
  return blocks.map((block, ordinal) => {
    const hex = digest(`${revision}:${ordinal}:${block.text}`);
    const id = [hex.slice(0, 8), hex.slice(8, 12), '5' + hex.slice(13, 16),
      'a' + hex.slice(17, 20), hex.slice(20, 32)].join('-');
    assert.equal(blockId(revision, ordinal, block.text), id);
    return { ...block, id, document_id: document, revision_id: revision, ordinal, content_hash: digest(block.text) };
  });
}

async function identical(name: string, reference: unknown, native: unknown) {
  const before = JSON.stringify(reference), after = JSON.stringify(native);
  await writeFile(join(output, `${name}.typescript.json`), before);
  await writeFile(join(output, `${name}.rust.json`), after);
  assert.equal(digest(after), digest(before), `${name}: JSON ordering or fingerprint changed`);
  assert.deepEqual(native, reference, `${name}: value, locator or identity changed`);
  return digest(before);
}

const results = [];
try {
  for (const entry of entries) {
    const path = join(corpusRoot, entry.file), bytes = await readFile(path);
    assert.equal(digest(bytes), entry.sha256);
    const details = await withProcessingContext(1, entry.sha256, async () => {
      let expected: ParsedBlock[], actual: ParsedBlock[];
      let expectedRanges: StructureRange[] = [], actualRanges: StructureRange[] = [];
      let words: number | undefined;
      if (entry.format === 'epub') {
        expected = parseEpub(bytes, expectedRanges);
        actual = await parseEpubFile(path, undefined, actualRanges, entry.sha256);
      } else if (entry.format === 'markdown') {
        const text = bytes.toString('utf8');
        expected = parseSource(text, entry.file, 'markdown');
        actual = parseSource(text, entry.file, 'markdown', await splitSource(text));
        expectedRanges = markdownStructure(text, entry.file);
        // Both pipelines deliberately use the same remark AST before binding.
        actualRanges = expectedRanges;
      } else {
        assert.equal(entry.format, 'pdf');
        const xml = execFileSync('pdftotext', ['-f', '1', '-l', '1', '-bbox-layout', '-enc', 'UTF-8', '-', '-'],
          { input: bytes, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 15_000 });
        const reference = parsePageText(xml, 1), page = await parsePdfPage(xml, 1);
        await identical('pdf-page', reference, page);
        words = reference.words.length;
        assert.ok(words > 0);
        expected = pageBlocks(reference, revision);
        actual = await pdfPageBlocks(page, revision);
      }
      assert.ok(expected.length > 0);
      const block_fingerprint = await identical(entry.format + '-blocks', expected, actual);
      const reference = sourceBlocks(expected), native = sourceBlocks(actual);
      const source_fingerprint = await identical(entry.format + '-source-identities', reference, native);
      const counts = { blocks: expected.length, block_fingerprint, source_fingerprint };
      if (entry.format === 'pdf') return { ...counts, pages: 1, words };
      assert.ok(expectedRanges.length > 0);
      await identical(entry.format + '-ranges', expectedRanges, actualRanges);
      const structure_fingerprint = await identical(entry.format + '-structure',
        bindStructure(revision, expectedRanges, reference), await bindSourceStructure(revision, actualRanges, native));
      if (entry.expected) {
        assert.equal(expected.length, entry.expected.block_count);
        assert.equal(expectedRanges.length, entry.expected.range_count);
        assert.equal(block_fingerprint, entry.expected.blocks);
        assert.equal(structure_fingerprint, entry.expected.structure);
      }
      return { ...counts, ranges: expectedRanges.length, structure_fingerprint };
    }, plan);
    results.push({ id: entry.id, input_sha256: entry.sha256, ...details });
    console.log(entry.id, 'TypeScript and Rust outputs match:', details.blocks, 'blocks');
  }

  const version = spawnSync('pdftotext', ['-v'], { encoding: 'utf8' });
  assert.equal(version.status, 0, 'Cannot record Poppler version');
  const source_file_sha256: Record<string, string> = {};
  for (const file of ['package-lock.json', 'scripts/check-processing-corpus.ts', 'scripts/processing-corpus.mjs',
    'docs/processing-corpus.json', 'tests/support/fixtures.mjs', 'server/processing/client.ts', 'server/processing/artifacts.ts',
    'server/processing/context.ts', 'server/processing/config.ts', 'server/processing/source.ts',
    'server/processing/epub.ts', 'server/processing/structure.ts', 'server/processing/text.ts',
    'server/processing/pdf.ts', 'server/pdf/text.ts', 'server/research/epub-parser.ts',
    'server/research/sources.ts', 'server/research/structure.ts', 'server/research/text.ts']) {
    source_file_sha256[file] = digest(await readFile(join(repositoryRoot, file)));
  }
  const report = {
    kind: 'processing-compatibility', corpus: local ? 'generated' : 'public-documents',
    application_sha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    dirty: Boolean(execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim()),
    worker_sha256: digest(await readFile(workerExecutable())), node: process.version, protocol: plan.protocol,
    engine: plan.engine, source_file_sha256, poppler: (version.stdout || version.stderr).split('\n')[0], results,
    limitations: ['Checks output parity, not throughput.', 'PDF comparison covers first-page text and bounding boxes.'],
  };
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
} finally { closeProcessingWorker(); }
