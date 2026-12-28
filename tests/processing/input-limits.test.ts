import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertNativeInput, NATIVE_INPUT_LIMIT_BYTES, withVerifiedNativeFile } from '../../server/research/input-limits.js';
import { parsePdf, parsePdfFile, parsePublishedPdf } from '../../server/research/pdf-parser.js';
import { eachPdfPage } from '../../server/tools/pages.js';
import { pdfFixture } from '../support/fixtures.mjs';

test('native input limits reject large files and stale metadata before decoding', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ferae-native-limits-'));
  try {
    const file = join(directory, 'large.pdf');
    const handle = await open(file, 'wx');
    await handle.truncate(NATIVE_INPUT_LIMIT_BYTES + 1);
    await handle.close();
    const limited = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'native_processing_limit';
    await assert.rejects(assertNativeInput(file), limited);
    await assert.rejects(assertNativeInput(file, 1), limited);
    await assert.rejects(parsePdfFile(file), limited);
    await assert.rejects(eachPdfPage(file, [1], async () => { assert.fail('must not render an oversized native input'); }), limited);
    await assert.rejects(assertNativeInput(join(directory, 'missing.pdf'), 2 * 1024 ** 3), limited);
    await writeFile(file, 'small');
    await assert.rejects(assertNativeInput(file, 1), { code: 'file_size_mismatch' });
    assert.equal(await assertNativeInput(file, 5), 5);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('file-backed PDF parsing preserves the existing text and physical locators', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ferae-pdf-file-'));
  try {
    const file = join(directory, 'file with spaces.pdf');
    const bytes = pdfFixture();
    await writeFile(file, bytes);
    assert.deepEqual(await parsePdfFile(file), await parsePdf(bytes));
    assert.deepEqual(await parsePublishedPdf(file, createHash('sha256').update(bytes).digest('hex')), await parsePdf(bytes));
    const aborted = new AbortController(); aborted.abort();
    await assert.rejects(parsePdfFile(file, aborted.signal), { name: 'AbortError' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('native publication fails if the verified file changes during a read', async t => {
  const root = await mkdtemp(join(tmpdir(), 'verified-native-'));
  t.after(() => rm(root, { recursive:true, force:true }));
  const path = join(root, 'book'), temporary = join(root, 'next');
  const original = Buffer.alloc(1024 * 1024 + 17, 1);
  const next = Buffer.from(original);
  next[next.length - 1] = 2;
  const hash = createHash('sha256').update(original).digest('hex');
  await writeFile(path, original);
  const changed = { code:'source_changed' };
  await assert.rejects(withVerifiedNativeFile(path, 'bad', undefined, async () => assert.fail()), { code:'source_fingerprint_invalid' });
  await assert.rejects(withVerifiedNativeFile(path, hash, undefined, async file => {
    assert.deepEqual(await readFile(file), original);
    await writeFile(path, next);
  }), changed);
  await assert.rejects(withVerifiedNativeFile(path, hash, undefined, async () => assert.fail()), changed);
  await writeFile(path, original);
  await assert.rejects(withVerifiedNativeFile(path, hash, undefined, async () => {
    await writeFile(temporary, next);
    await rename(temporary, path);
  }), changed);
  await writeFile(path, original);
  const abort = new AbortController();
  await assert.rejects(withVerifiedNativeFile(path, hash, abort.signal, async () => { abort.abort(); }), { name:'AbortError' });
  await assert.rejects(withVerifiedNativeFile(path, hash, abort.signal, async () => assert.fail()), { name:'AbortError' });
  assert.deepEqual(await withVerifiedNativeFile(path, hash, undefined, file => readFile(file)), original);
});
