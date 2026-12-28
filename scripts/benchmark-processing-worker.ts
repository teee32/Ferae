import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { splitText, tokenize } from '../server/research/text.js';
import { splitSource } from '../server/processing/text.js';
import { closeProcessingWorker } from '../server/processing/client.js';
import { parseEpub } from '../server/research/epub-parser.js';
import { parseEpubFile } from '../server/processing/epub.js';

// Invoked only by benchmark-processing.mjs in a disposable processing directory.
const mode = process.env.FERAE_BENCH_MODE!;
const baseline = mode === 'baseline-ts' ? process.env.FERAE_BENCH_BASELINE : undefined;
if (mode === 'baseline-ts' && !baseline) throw new Error('Missing reference checkout');
const helpers = baseline
  ? await import(pathToFileURL(join(baseline, 'server/research/text.ts')).href) as typeof import('../server/research/text.js')
  : { splitText, tokenize };
const epubParser = baseline && process.env.FERAE_BENCH_OPERATION === 'epub'
  ? (await import(pathToFileURL(join(baseline, 'server/research/epub-parser.ts')).href) as typeof import('../server/research/epub-parser.js')).parseEpub
  : parseEpub;
const sample = '\ufeff# 中文与 emoji 😀\r\n\r\nResearch evidence. 重复文字；逐页定位。\r\n' + 'Long paragraph '.repeat(120) + '\n';
const text = process.env.FERAE_BENCH_OPERATION === 'epub' ? '' : sample.repeat(512);
const split = mode === 'rust' ? splitSource : helpers.splitText;
const token = helpers.tokenize;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const inputHash = process.env.FERAE_BENCH_OPERATION === 'epub'
  ? createHash('sha256').update(await readFile(process.env.FERAE_BENCH_EPUB!)).digest('hex') : digest(text);
const times: number[] = [];
let outputHash = '';
try {
  const iterations = Number(process.env.FERAE_BENCH_SAMPLES);
  // Warm samples exclude one untimed execution, including worker startup.
  for (let i = process.env.FERAE_BENCH_CACHE === 'warm' ? -1 : 0; i < iterations; i++) {
    const begin = performance.now();
    const blocks = process.env.FERAE_BENCH_OPERATION === 'epub' ? [] : (await split(text)).map(({ text, start, end }) => ({ text, start, end }));
    // The index preparation comparison keeps Intl.Segmenter and normalization
    // identical. Reusing its instance is separately visible in optimized TS.
    const records = process.env.FERAE_BENCH_OPERATION === 'epub'
      ? mode === 'rust' ? await parseEpubFile(process.env.FERAE_BENCH_EPUB!) : epubParser(await readFile(process.env.FERAE_BENCH_EPUB!))
      : process.env.FERAE_BENCH_OPERATION === 'index-preparation'
        ? blocks.map(block => ({ ...block, terms: token(block.text) })) : blocks;
    const elapsed = performance.now() - begin;
    const hash = digest(JSON.stringify(records));
    if (outputHash && hash !== outputHash) throw new Error('Nondeterministic processing output');
    outputHash = hash;
    if (i >= 0) times.push(elapsed);
  }
  process.stdout.write(JSON.stringify({ mode, times_ms: times, output_sha256: outputHash, input_sha256: inputHash, input_utf16_units: text.length || null }));
} finally { closeProcessingWorker(); }
