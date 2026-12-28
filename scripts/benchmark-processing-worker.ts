import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { splitText, tokenize } from '../server/research/text.js';
import { splitSource } from '../server/processing/text.js';
import { closeProcessingWorker } from '../server/processing/client.js';
import { parseEpub } from '../server/research/epub-parser.js';
import { parseEpubFile } from '../server/processing/epub.js';

// Invoked only by benchmark-processing.mjs in a disposable processing directory.
const mode = process.env.VIBE_BENCH_MODE!;
const baseline = await import(pathToFileURL(process.env.VIBE_BENCH_BASELINE!).href) as { splitText: typeof splitText; tokenize: typeof tokenize };
const sample = '\ufeff# 中文与 emoji 😀\r\n\r\nResearch evidence. 重复文字；逐页定位。\r\n' + 'Long paragraph '.repeat(120) + '\n';
const text = process.env.VIBE_BENCH_OPERATION === 'epub' ? '' : sample.repeat(512);
const split = mode === 'baseline-ts' ? baseline.splitText : mode === 'optimized-ts' ? splitText : splitSource;
const token = mode === 'baseline-ts' ? baseline.tokenize : tokenize;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const inputHash = process.env.VIBE_BENCH_OPERATION === 'epub'
  ? createHash('sha256').update(await readFile(process.env.VIBE_BENCH_EPUB!)).digest('hex') : digest(text);
const times: number[] = [];
let outputHash = '';
try {
  const iterations = Number(process.env.VIBE_BENCH_SAMPLES);
  // Warm samples exclude one untimed execution, including worker startup.
  for (let i = process.env.VIBE_BENCH_CACHE === 'warm' ? -1 : 0; i < iterations; i++) {
    const begin = performance.now();
    const blocks = process.env.VIBE_BENCH_OPERATION === 'epub' ? [] : (await split(text)).map(({ text, start, end }) => ({ text, start, end }));
    // The index preparation comparison keeps Intl.Segmenter and normalization
    // identical. Reusing its instance is separately visible in optimized TS.
    const records = process.env.VIBE_BENCH_OPERATION === 'epub'
      ? mode === 'rust' ? await parseEpubFile(process.env.VIBE_BENCH_EPUB!) : parseEpub(await readFile(process.env.VIBE_BENCH_EPUB!))
      : process.env.VIBE_BENCH_OPERATION === 'index-preparation'
        ? blocks.map(block => ({ ...block, terms: token(block.text) })) : blocks;
    const elapsed = performance.now() - begin;
    const hash = digest(JSON.stringify(records));
    if (outputHash && hash !== outputHash) throw new Error('Nondeterministic processing output');
    outputHash = hash;
    if (i >= 0) times.push(elapsed);
  }
  process.stdout.write(JSON.stringify({ mode, times_ms: times, output_sha256: outputHash, input_sha256: inputHash, input_utf16_units: text.length || null }));
} finally { closeProcessingWorker(); }
