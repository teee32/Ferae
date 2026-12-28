#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as http from 'node:http';
import { unzipSync, zipSync } from 'fflate';
import { epubFixture, markdownFixture, pdfFixture } from '../tests/support/fixtures.mjs';

export const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const corpusRoot = join(repositoryRoot, 'work', 'processing-corpus');
export const corpusManifest = JSON.parse(await readFile(join(repositoryRoot, 'docs', 'processing-corpus.json'), 'utf8'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

// Generate the exact same bytes on clean checkouts, independently of timezone,
// line-ending configuration, ZIP entry timestamps and Git object availability.
function fixture(name) {
  switch (name) {
    case 'markdown': return Buffer.from('\uFEFF# Fluid dynamics 🧊\r\n\r\n' + markdownFixture.repeat(27));
    case 'pdf': return pdfFixture();
    case 'epub': return Buffer.from(zipSync(unzipSync(epubFixture()), {
      level: 0, mtime: new Date(2020, 0, 1),
    }));
    default: throw new Error('Unknown generated corpus input');
  }
}

function checked(entry, bytes) {
  if (bytes.length !== entry.bytes || hash(bytes) !== entry.sha256)
    throw new Error(`${entry.file}: pinned size/SHA-256 mismatch; do not silently update the corpus manifest`);
  return bytes;
}

async function download(entry) {
  const restoreProxy = http.setGlobalProxyFromEnv?.();
  const failures = [];
  try {
    for (const url of entry.download_urls) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const reader = response.body.getReader();
        const parts = [];
        let size = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > entry.bytes) throw new Error('response exceeds pinned size');
            parts.push(Buffer.from(value));
          }
        } finally { await reader.cancel(); }
        return checked(entry, Buffer.concat(parts));
      } catch (error) { failures.push(`${url}: ${error.message}`); }
    }
    throw new Error(`${entry.file}: download unavailable or upstream bytes changed\n${failures.join('\n')}`);
  } finally { restoreProxy?.(); }
}

export async function ensureCorpus({ fetchMissing = false, local = false, directory = corpusRoot } = {}) {
  assert.ok(!(local && fetchMissing), 'Local fixtures never use the network');
  const entries = local ? corpusManifest.local
    : [...corpusManifest.entries, ...corpusManifest.local.filter(entry => entry.format === 'markdown')];
  if (local || fetchMissing) await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const entry of entries) {
    const path = join(directory, entry.file);
    const generated = entry.fixture ? checked(entry, fixture(entry.fixture)) : undefined;
    const existing = await readFile(path).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (existing) checked(entry, existing);
    else {
      if (!local && !fetchMissing) throw new Error(`Missing ${entry.file}; run node scripts/processing-corpus.mjs --fetch`);
      const bytes = generated ?? await download(entry);
      await writeFile(path, checked(entry, bytes), { flag: 'wx', mode: 0o600 });
    }
    if (fetchMissing && entry.notice) {
      const expected = entry.notice + '\n';
      await writeFile(path + '.NOTICE.txt', expected, { mode: 0o600, flag: 'wx' }).catch(async error => {
        if (error.code !== 'EEXIST') throw error;
        assert.equal(await readFile(path + '.NOTICE.txt', 'utf8'), expected, 'Existing corpus attribution differs');
      });
    }
  }
  return entries;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode = '--check', ...rest] = process.argv.slice(2);
  assert.ok(!rest.length && ['--local', '--check', '--fetch'].includes(mode),
    'Usage: node scripts/processing-corpus.mjs [--local|--check|--fetch]');
  const entries = await ensureCorpus({ fetchMissing: mode === '--fetch', local: mode === '--local' });
  for (const entry of entries) console.log(`${entry.sha256}  ${entry.file} (${entry.bytes} bytes)`);
}
