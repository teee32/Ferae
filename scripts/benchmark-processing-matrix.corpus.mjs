// Inputs live outside the repository or under ignored work/. Never update a digest on download.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { corpusManifest, ensureCorpus } from './processing-corpus.mjs';

export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export const entries = [
  ...corpusManifest.entries.filter(entry => entry.format === 'epub' || entry.format === 'pdf'),
  {
    id: 'joss-01124', file: 'joss-01124.pdf', format: 'pdf', bytes: 134115,
    sha256: 'b106869ec0acc096d7025d3b17f4e11600cad4ac669bb9ab11a9313dc76a8917',
    source: 'https://joss.theoj.org/papers/10.21105/joss.01124',
    download_urls: ['https://joss.theoj.org/papers/10.21105/joss.01124.pdf'],
    notice: 'Zijie Zhao and Maxime Marin (2019). A MATLAB toolbox to detect and analyze marine heatwaves. JOSS 4(33), 1124. https://doi.org/10.21105/joss.01124 . CC BY 4.0 https://creativecommons.org/licenses/by/4.0/ . PDF unchanged. Text derived with pdftotext for parsing and binding tests.',
  },
];

export async function localEntries() {
  const inputs = await ensureCorpus({ local: true });
  return inputs.filter(entry => entry.format !== 'markdown');
}

export function epubExpectation(sha256) {
  const entry = [...corpusManifest.entries, ...corpusManifest.local]
    .find(input => input.format === 'epub' && input.sha256 === sha256);
  assert.ok(entry?.expected, 'Missing pinned EPUB outputs');
  return entry.expected;
}

// Only checked inputs from the pinned manifests may reach Poppler.
function poppler(tool, data, args) {
  return execFileSync(tool, args, {
    input: data, encoding: 'utf8', timeout: 15_000, maxBuffer: 8 * 1024 ** 2,
    env: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
  });
}

export async function corpus(base, profile, inputs = entries) {
  const input = [];
  const add = (group, file, format, bytes, pages) => {
    const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    input.push({ group, file, format, data, bytes: data.length, sha256: sha(data), pages });
  };
  const small = profile === 'cold' ? 1 : profile === 'smoke' ? 3 : profile === 'pilot' ? 12 : 64;
  for (let i = 0; i < small; i++) {
    const note = '## Sensor ' + i + '\r\n\r\nPressure drop at 叶片 ' + i + '. Check the pressure **range**. 🧊\r\n\r\n';
    add('small', 'note-' + i + '.md', 'markdown', note.repeat(4 + (i % 14)));
  }
  if (profile === 'cold') return input;
  const lines = (n, make) => Array.from({ length: n }, (_, i) => make(i)).join('');
  const article = n => lines(n, i =>
    (i % 10 === 0 ? '## Pressure distribution ' + i + '\n\n' : '') + 'Sample ' + i + '. ' +
    'A thin boundary layer near the surface modifies the local cooling rate. '.repeat(16) + '\n\n');
  add('medium', 'experiment.md', 'markdown', article(100));
  add('large', 'model.md', 'markdown', article(1024));
  add('mixed', '换热.md', 'markdown', lines(120, i =>
    '### 第 ' + i + ' 组实验\r\n\r\n' + '流量升高后，boundary layer 变薄。速度 12.4 m/s，ΔT = 5 K. '.repeat(8) + '\r\n\r\n'));
  add('unicode', 'Unicode.md', 'markdown', '\uFEFF# Notes\r\n\r\n' + lines(80, i =>
    String(i) + ' 👩🏽‍🔬👨‍👩‍👧‍👦 e\u0301 é 𝛂 𠀋 🇯🇵 🏳️‍🌈 1️⃣ 京都 か\u3099 한글 𐐀 हिंदी العَرَبِيَّة\r\n\r\n'));
  add('csv', 'measurements.csv', 'csv', 'id,channel,description,value\r\n' +
    lines(640, i => i + ',温度,"Sensor ' + (i % 7) + ', ""A""",' + (273 + i / 16) + '\r\n'));
  add('tex', 'analysis.tex', 'latex', '\\documentclass{article}\n\\begin{document}\n' +
    lines(200, i => '\\section{结果 ' + i + '}\nThe measured flux is $q_' + i + '= -k\\nabla T$.\n\n') +
    '\\end{document}\n');
  for (const entry of inputs) {
    const path = join(base, entry.file);
    const data = await readFile(path);
    assert.equal(data.length, entry.bytes, entry.file + ': byte length');
    assert.equal(sha(data), entry.sha256, entry.file + ': pinned SHA-256');
    if (entry.format === 'epub') {
      add('epub', entry.file, 'epub', data);
      continue;
    }
    const count = Number(poppler('pdfinfo', data, ['-']).match(/^Pages:\s*(\d+)/m)?.[1]);
    assert.ok(Number.isSafeInteger(count) && count >= 1 && count <= 20);
    const pages = Array.from({ length: count }, (_, i) =>
      poppler('pdftotext', data, ['-f', String(i + 1), '-l', String(i + 1), '-bbox-layout', '-enc', 'UTF-8', '-', '-']));
    add(entry.id, entry.file, 'pdf', data, pages);
    if (entry.id === 'joss-01124') {
      add('article', 'marine-heatwaves.md', 'markdown', poppler('pdftotext', data, ['-enc', 'UTF-8', '-nopgbrk', '-', '-']));
    }
  }
  // Exercise the real 8 MiB boundary without changing the configured upload chunk size.
  if (profile !== 'smoke') {
    const series = lines(100, i => 'sensor_' + i + ',surface_temperature,liquid_phase,normal_operation,293.15\r\n');
    const large = Buffer.from(series.repeat(Math.ceil((8 * 1024 ** 2 + 4096) / series.length)));
    assert.ok(large.length > 8 * 1024 ** 2 && large.length < 9 * 1024 ** 2);
    add('multichunk', 'series.csv', 'csv', large);
  }
  return input;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values: args } = parseArgs({ options: {
    corpus: { type: 'string', default: 'work/processing-corpus' }, fetch: { type: 'boolean' },
  } });
  if (args.fetch) await mkdir(args.corpus, { recursive: true, mode: 0o700 });
  for (const entry of entries) {
    const file = join(args.corpus, entry.file);
    const existing = await readFile(file).catch(error => {
      if (!args.fetch || error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!existing) {
      let fetched;
      for (const url of entry.download_urls.toReversed()) {
        try {
          const data = execFileSync('curl', ['--disable', '--fail', '--silent', '--show-error', '--location',
            '--proto', '=https', '--max-time', '30', '--max-filesize', String(entry.bytes), url],
            { maxBuffer: entry.bytes + 1024 });
          if (data.length === entry.bytes && sha(data) === entry.sha256) { fetched = data; break; }
        } catch { /* Try another pinned mirror. Never accept a regenerated edition. */ }
      }
      assert.ok(fetched, entry.file + ': pinned input unavailable. Restore the exact approved bytes');
      await writeFile(file, fetched, { flag: 'wx', mode: 0o600 });
    }
    const bytes = existing ?? await readFile(file);
    assert.equal(bytes.length, entry.bytes, entry.file + ': size mismatch');
    assert.equal(sha(bytes), entry.sha256, entry.file + ': digest mismatch');
    if (args.fetch) await writeFile(file + '.NOTICE.txt', entry.notice + '\n', { mode: 0o600, flag: 'wx' })
      .catch(async error => {
        if (error.code !== 'EEXIST') throw error;
        assert.equal(await readFile(file + '.NOTICE.txt', 'utf8'), entry.notice + '\n', 'Existing attribution differs');
      });
    console.log(entry.sha256, entry.file);
  }
}
