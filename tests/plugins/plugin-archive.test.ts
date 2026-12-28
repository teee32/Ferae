import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync, gunzipSync } from 'node:zlib';
import { zipSync } from 'fflate';
import { pack, type Header } from 'tar-stream';
import { unpackPlugin } from '../../server/plugins/archive.js';

const skill = Buffer.from('---\nname: notes\ndescription: review\n---\nread');
const invalid = { statusCode: 422, code: 'plugin_package_invalid' };
const oversize = { statusCode: 413, code: 'plugin_package_too_large' };

function zip(files: Record<string, Buffer>) {
  return Buffer.from(zipSync(files, { level: 1 }));
}
type TarFile = Pick<Header, 'name'> & Partial<Header> & { body?: Buffer };
async function tar(files: TarFile[]) {
  const writer = pack();
  for (const { body, ...header } of files) writer.entry(header, body ?? Buffer.alloc(0));
  writer.finalize();
  const chunks: Buffer[] = [];
  for await (const chunk of writer) chunks.push(Buffer.from(chunk as Uint8Array));
  return gzipSync(Buffer.concat(chunks));
}

test('plugin archives expose the same in-memory files from zip, tar.gz and standalone SKILL.md', async () => {
  const files = { 'SKILL.md': skill, 'references/原文.md': Buffer.from('source'), 'scripts/check.js': Buffer.from('throw Error()') };
  const entries = await unpackPlugin(zip(files), 'example.zip');
  assert.deepEqual(entries, new Map(Object.entries(files)));
  const tgz = await tar([{ name: './', type: 'directory' }, { name: './references/', type: 'directory' },
    ...Object.entries(files).map(([name, body]) => ({ name: './' + name, body }))]);
  assert.deepEqual(await unpackPlugin(tgz, 'example.tar.gz'), entries);
  assert.deepEqual(await unpackPlugin(skill, 'SKILL.md'), new Map([['SKILL.md', skill]]));
  for (const name of ['other.md', '../SKILL.md', 'notes.js', 'unknown.tar']) await assert.rejects(unpackPlugin(skill, name), invalid);
});

test('§11.1 reject the entire package if any path escapes or conflicts, including implicit directories', async () => {
  const paths = ['..', '../esc', 'ok/../esc', '/absolute', 'C:/escape', 'a\\b', 'a\0b', 'a//b', 'a/./b', 'a/../../b'];
  for (const name of paths) {
    await assert.rejects(unpackPlugin(zip({ 'SKILL.md': skill, [name]: skill }), 'x.zip'), invalid, name);
    await assert.rejects(unpackPlugin(await tar([{ name: 'SKILL.md', body: skill }, { name, body: skill }]), 'x.tar.gz'), invalid, name);
  }
  for (const [a, b] of [['A', 'a'], ['a', './a'], ['é.md', 'e\u0301.md'], ['a', 'a/file'], ['a/file', 'a'], ['A/file', 'a/other']]) {
    await assert.rejects(unpackPlugin(zip({ [a]: skill, [b]: skill }), 'x.zip'), invalid, b);
    await assert.rejects(unpackPlugin(await tar([{ name: a }, { name: b }]), 'x.tar.gz'), invalid, b);
  }
  await assert.rejects(unpackPlugin(await tar([{ name: 'a' }, { name: 'a' }]), 'x.tar.gz'), invalid);
  // Mutate a well-formed central/local pair to create exact duplicate names, impossible with an object-keyed ZIP writer.
  const duplicate = zip({ 'file-1': skill, 'file-2': skill });
  duplicate.write('file-1', duplicate.indexOf('file-2'));
  duplicate.write('file-1', duplicate.indexOf('file-2'));
  await assert.rejects(unpackPlugin(duplicate, 'x.zip'), invalid);
});

test('§11.1 links, device entries, FIFO and ambiguous or damaged archives are rejected', async () => {
  for (const type of ['link', 'symlink', 'character-device', 'block-device', 'fifo', 'contiguous-file'] as const) {
    const bytes = await tar([{ name: 'SKILL.md', body: skill }, { type, name: 'special', linkname: '../escape' }]);
    await assert.rejects(unpackPlugin(bytes, 'x.tar.gz'), invalid, type);
  }
  for (const type of [0o120000, 0o060000, 0o020000, 0o010000, 0o140000]) {
    const bytes = zip({ 'SKILL.md': skill });
    const central = bytes.indexOf('PK\x01\x02');
    bytes.writeUInt32LE(type * 65536, central + 38);
    await assert.rejects(unpackPlugin(bytes, 'x.zip'), invalid);
  }
  const mismatched = zip({ 'SKILL.md': skill });
  mismatched.write('../x.txt', 30);
  await assert.rejects(unpackPlugin(mismatched, 'x.zip'), invalid);
  const crc = zip({ 'SKILL.md': skill });
  crc.writeUInt32LE(1, 14);
  crc.writeUInt32LE(1, crc.indexOf('PK\x01\x02') + 16);
  await assert.rejects(unpackPlugin(crc, 'x.zip'), invalid);
  const short = gunzipSync(await tar([{ name: 'SKILL.md', body: skill }])).subarray(0, 1024);
  await assert.rejects(unpackPlugin(gzipSync(short), 'x.tar.gz'), invalid);
  await assert.rejects(unpackPlugin(await tar([{ name: 'SKILL.md', pax: { size: '1024' }, body: skill }]), 'x.tar.gz'), invalid);
  for (const suffix of ['zip', 'tar.gz']) await assert.rejects(unpackPlugin(skill, 'bad.' + suffix), invalid);
});

test('§11.1 limits cover inflated bytes, declared sizes, count, path depth and standalone text', async () => {
  const MiB = 1024 * 1024;
  await assert.rejects(unpackPlugin(Buffer.alloc(MiB + 1), 'SKILL.md'), oversize);
  const deep = 'a/'.repeat(12) + 'file';
  await assert.rejects(unpackPlugin(zip({ [deep]: skill }), 'x.zip'), oversize);
  await assert.rejects(unpackPlugin(await tar([{ name: deep }]), 'x.tar.gz'), oversize);
  const tooMany = Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [String(i), Buffer.alloc(0)]));
  await assert.rejects(unpackPlugin(zip(tooMany), 'x.zip'), oversize);
  const bomb = zip({ bomb: Buffer.alloc(16 * MiB + 1) });
  await assert.rejects(unpackPlugin(bomb, 'x.zip'), oversize);
  bomb.writeUInt32LE(1, 22);
  bomb.writeUInt32LE(1, bomb.indexOf('PK\x01\x02') + 24);
  await assert.rejects(unpackPlugin(bomb, 'x.zip'), invalid);
  const chunk = Buffer.alloc(16 * MiB);
  await assert.rejects(unpackPlugin(zip({ a: chunk, b: chunk, c: chunk, d: chunk, e: skill }), 'x.zip'), oversize);
});
