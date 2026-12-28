import test from 'node:test';
import assert from 'node:assert/strict';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { listArchive } from '../../server/research/archive.js';
import { readArchive } from '../../server/research/sources.js';
import { HttpError } from '../../server/errors.js';

function locate(zip: Uint8Array): { view: DataView; end: number; directory: number } {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = zip.length - 22;
  while (view.getUint32(end, true) !== 0x06054b50) end -= 1;
  return { view, end, directory: view.getUint32(end + 16, true) };
}

/** Rewrite the first central-directory entry's declared uncompressed size. */
function declareSize(zip: Uint8Array, size: number): Uint8Array {
  const copy = zip.slice();
  const { view, directory } = locate(copy);
  view.setUint32(directory + 24, size, true);
  view.setUint32(22, size, true);
  return copy;
}

/** Move every 32-bit size and offset into ZIP64 extra fields and end records. */
function toZip64(zip: Uint8Array): Uint8Array {
  const { view, end, directory } = locate(zip);
  const count = view.getUint16(end + 10, true);
  const records: Uint8Array[] = [];
  let cursor = directory;
  for (let index = 0; index < count; index += 1) {
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const fixed = zip.slice(cursor, cursor + 46 + nameLength + extraLength);
    const extra = new Uint8Array(28);
    const extraView = new DataView(extra.buffer);
    extraView.setUint16(0, 1, true); extraView.setUint16(2, 24, true);
    extraView.setBigUint64(4, BigInt(view.getUint32(cursor + 24, true)), true);
    extraView.setBigUint64(12, BigInt(view.getUint32(cursor + 20, true)), true);
    extraView.setBigUint64(20, BigInt(view.getUint32(cursor + 42, true)), true);
    const fixedView = new DataView(fixed.buffer);
    fixedView.setUint32(20, 0xffffffff, true); fixedView.setUint32(24, 0xffffffff, true); fixedView.setUint32(42, 0xffffffff, true);
    fixedView.setUint16(30, extraLength + 28, true);
    records.push(fixed, extra, zip.slice(cursor + 46 + nameLength + extraLength, cursor + 46 + nameLength + extraLength + commentLength));
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  const directoryBytes = Buffer.concat(records);
  const end64 = new Uint8Array(56); const end64View = new DataView(end64.buffer);
  end64View.setUint32(0, 0x06064b50, true); end64View.setBigUint64(4, 44n, true); end64View.setUint16(12, 45, true); end64View.setUint16(14, 45, true);
  end64View.setBigUint64(24, BigInt(count), true); end64View.setBigUint64(32, BigInt(count), true);
  end64View.setBigUint64(40, BigInt(directoryBytes.length), true); end64View.setBigUint64(48, BigInt(directory), true);
  const locator = new Uint8Array(20); const locatorView = new DataView(locator.buffer);
  locatorView.setUint32(0, 0x07064b50, true); locatorView.setBigUint64(8, BigInt(directory + directoryBytes.length), true); locatorView.setUint32(16, 1, true);
  const tail = new Uint8Array(22); const tailView = new DataView(tail.buffer);
  tailView.setUint32(0, 0x06054b50, true); tailView.setUint16(8, 0xffff, true); tailView.setUint16(10, 0xffff, true);
  tailView.setUint32(12, 0xffffffff, true); tailView.setUint32(16, 0xffffffff, true);
  return new Uint8Array(Buffer.concat([zip.slice(0, directory), directoryBytes, end64, locator, tail]));
}

function rejected(action: () => unknown, status: number, code: string): void {
  assert.throws(action, (error: unknown) => error instanceof HttpError && error.statusCode === status && error.code === code);
}

test('archive entries cannot inflate beyond the size they declared', () => {
  const actual = 8 * 1024 * 1024;
  const honest = zipSync({ 'paper.tex': new Uint8Array(actual) }, { level: 9 });
  assert.ok(honest.length < 64 * 1024, 'fixture must be a highly compressible entry');
  // The forged directory claims 16 bytes, passing every declared-size limit.
  rejected(() => readArchive(declareSize(honest, 16), 1024), 422, 'invalid_archive');
  // A declaration larger than the real content is equally inconsistent.
  rejected(() => readArchive(declareSize(honest, actual + 1)), 422, 'invalid_archive');
  rejected(() => readArchive(honest, actual - 1), 413, 'archive_too_large');
  assert.equal(readArchive(honest, actual)['paper.tex']?.byteLength, actual);
});

test('archive reader matches the reference decoder for ordinary ZIP content', () => {
  const binary = Uint8Array.from({ length: 70000 }, (_value, index) => (index * 31 + (index >> 3)) & 255);
  const input = {
    'main.tex': strToU8('\\documentclass{article}\n\\begin{document}正文\\end{document}\n'),
    'figures/plot.bin': binary,
    'notes/读书笔记.md': strToU8('# 笔记\n'),
    'empty.txt': new Uint8Array(0),
    'stored.bin': [binary.subarray(0, 4096), { level: 0 }] as [Uint8Array, { level: 0 }],
  };
  const zip = zipSync(input, { level: 6 });
  const reference = unzipSync(zip);
  const files = readArchive(zip);
  assert.deepEqual(Object.keys(files).sort(), Object.keys(reference).sort());
  for (const [name, content] of Object.entries(reference)) assert.deepEqual(Buffer.from(files[name]!), Buffer.from(content), name);
});

test('archive reader supports ZIP64 records and rejects unsupported or hostile structures', () => {
  const zip = zipSync({ 'a.tex': strToU8('alpha '.repeat(200)), 'b/c.tex': strToU8('beta') });
  const zip64 = toZip64(zip);
  assert.deepEqual(listArchive(zip64).map(entry => [entry.name, entry.size]), [['a.tex', 1200], ['b/c.tex', 4]]);
  assert.equal(new TextDecoder().decode(readArchive(zip64)['b/c.tex']), 'beta');

  const many = zipSync(Object.fromEntries(Array.from({ length: 10001 }, (_value, index) => [`f${index}.txt`, new Uint8Array(0)])));
  rejected(() => readArchive(many), 413, 'archive_too_large');

  const encrypted = zip.slice(); const { view, directory } = locate(encrypted);
  view.setUint16(directory + 8, view.getUint16(directory + 8, true) | 1, true);
  rejected(() => readArchive(encrypted), 422, 'invalid_archive');

  const unknownMethod = zip.slice(); const second = locate(unknownMethod);
  second.view.setUint16(second.directory + 10, 14, true);
  rejected(() => readArchive(unknownMethod), 422, 'invalid_archive');

  rejected(() => readArchive(zip.subarray(0, zip.length - 30)), 422, 'invalid_archive');
  rejected(() => readArchive(new Uint8Array(4)), 422, 'invalid_archive');

  // Rename in place: the reference encoder cannot itself emit this entry name.
  const renamed = Buffer.from(zipSync({ 'aaproto__': strToU8('x'), 'safe.tex': strToU8('y') }));
  for (let at = renamed.indexOf('aaproto__'); at >= 0; at = renamed.indexOf('aaproto__')) renamed.write('__proto__', at);
  const named = readArchive(renamed);
  assert.equal(Object.getPrototypeOf(named), Object.prototype);
  assert.deepEqual(Object.keys(named).sort(), ['__proto__', 'safe.tex']);
});
