// Isolate JavaScript preparation of normalized_text and tokenized_text from
// PostgreSQL, upload I/O and the separate chunking processor. Synthetic only.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setImmediate as yieldNow } from 'node:timers/promises';
import * as textApi from '../dist-server/research/text.js';

const { normalizeSearch } = textApi;
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
// The script can be copied into work/ on the pre-change release, where
// tokenize is the reference and prepareSearchText doesn't exist yet.
const referenceWords = textApi.prepareSearchText
  ? (text) => [...segmenter.segment(normalizeSearch(text))].filter((part) => part.isWordLike).map((part) => part.segment)
  : textApi.tokenize;

function direct(normalized) {
  const words = [];
  for (const part of segmenter.segment(normalized)) {
    if (part.isWordLike) words.push(part.segment);
  }
  return words.join(' ');
}

const types = ['legacy', 'iterator', 'once'];
const orders = ['012', '210', '120', '021', '201', '102'];
const corpus = {
  long: Array.from({ length: 1000 }, (_, i) =>
    ('File ' + i + ' block 中文😀 ' + 'research blade cooling heat transfer evidence '.repeat(30)).slice(0, 1098)),
  cjk: Array.from({ length: 1000 }, (_, i) => i + ' ' + 'blade cooling 中文 '.repeat(62)),
};
function row(mode, text) {
  if (mode === 'once' && textApi.prepareSearchText) {
    const { normalized, terms } = textApi.prepareSearchText(text);
    return [normalized, terms];
  }
  const normalized = normalizeSearch(text);
  const words = mode === 'legacy' ? referenceWords(text).join(' ') :
    direct(mode === 'iterator' ? normalizeSearch(text) : normalized);
  return [normalized, words];
}
for (const [kind, blocks] of Object.entries(corpus)) {
  const hash = createHash('sha256');
  for (const text of blocks) {
    const reference = row('legacy', text);
    for (const mode of types.slice(1)) assert.deepEqual(row(mode, text), reference);
    hash.update(JSON.stringify(reference));
  }
  const output = hash.digest('hex');
  for (const [repeat, order] of orders.entries()) {
    for (const idx of order) {
      const mode = types[Number(idx)];
      const cpu = process.cpuUsage();
      const start = performance.now();
      let size = 0;
      for (const [index, text] of blocks.entries()) {
        if (index % 16 === 15) await yieldNow();
        const [normalized, words] = row(mode, text);
        size += normalized.length + words.length;
      }
      const ms = performance.now() - start;
      const delta = process.cpuUsage(cpu);
      console.log(JSON.stringify({ kind, mode, repeat, ms: +ms.toFixed(3),
        cpu_ms: (delta.user + delta.system) / 1000, blocks: blocks.length, size, output }));
    }
  }
}
