// Run with node --import tsx. --checkout selects the matching adapter and --worker selects its binary.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { checkout: { type: 'string', default: '.' }, worker: { type: 'string' }, mode: { type: 'string', default: 'legacy' } } });
assert.ok(['rust', 'legacy'].includes(values.mode));
const checkout = resolve(values.checkout);
const root = await mkdtemp(join(tmpdir(), 'ferae-pdf-blocks-'));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
process.env.FERAE_PROCESSING_ROOT = root;
process.env.FERAE_PDF_TEXT_PROCESSOR = values.mode;
if (values.worker) process.env.FERAE_PROCESSING_WORKER = resolve(values.worker);
const { pdfPageBlocks } = await import(pathToFileURL(join(checkout, 'server/processing/pdf.ts')));
const { pageBlocks } = await import(pathToFileURL(join(checkout, 'server/pdf/text.ts')));
const { closeProcessingWorker } = await import(pathToFileURL(join(checkout, 'server/processing/client.ts')));
const vocabulary = ['pressure', '比热容', '📖', 'geometry', '高温相变'];
const words = Array.from({ length: 16000 }, (_, i) => ({
  text: i === 512 ? '😀'.repeat(1801) + '\ud800' : vocabulary[i % vocabulary.length],
  rect: [(i % 20) / 22, (Math.floor(i / 20) % 40) / 42, 1 / 26, 1 / 47],
  line: Math.floor(i / 20), block: Math.floor(i / 200),
}));
const page = { width: 612, height: 792, page: 1, words, text: words.map(word => word.text).join(' ') };
const revision = '467cbff4-cb3d-41ba-98c6-43207cde0b87';
const expected = sha(JSON.stringify(pageBlocks(page, revision)));
const samples = [];
try {
  for (let i = 0; i < 15; i++) {
    const start = performance.now();
    const blocks = await pdfPageBlocks(page, revision);
    const ms = performance.now() - start;
    assert.equal(sha(JSON.stringify(blocks)), expected);
    if (i >= 3) samples.push(ms);
  }
  const sorted = samples.toSorted((a, b) => a - b);
  console.log(JSON.stringify({ git_sha: execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    mode: values.mode, worker_sha256: values.worker && sha(await readFile(values.worker)), word_count: words.length,
    page_sha256: sha(JSON.stringify(page)), blocks_sha256: expected, median_ms: sorted[5], p95_ms: sorted[11], samples_ms: samples }));
} finally {
  closeProcessingWorker();
  await rm(root, { recursive: true, force: true });
}
