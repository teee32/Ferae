import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { checkoutProject, returnProject } from './native-artifacts.ts';
import { downloadSource, readReceipt, stableSource, validateSource } from './native-files.mjs';
import { cliSession, cliSetting, sha } from './work-client.mjs';
import { edit } from './native-vim.mjs';

async function scratch(t) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'ferae-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('portable client pins revision, project and digest, preserving an uncertain save key', async () => {
  const source = Buffer.from('# Intro\r\n');
  const base = { id: randomUUID(), artifact_id: randomUUID(), project_id: randomUUID(), kind: 'markdown',
    sha256: sha(source), byte_size: source.length, input_version_ids: [randomUUID()] };
  let current = base;
  const attempts = [];
  const api = {
    async get(path) {
      if (path === '/artifact-versions/' + base.id) return base;
      assert.equal(path, '/artifacts/' + base.artifact_id);
      return current;
    },
    async content(id) { assert.equal(id, base.id); return new Response(source); },
    async save(target, bytes, key) {
      assert.equal(target.expected_version_id, base.id);
      assert.deepEqual(target.input_version_ids, base.input_version_ids);
      attempts.push(key);
      if (attempts.length === 1) throw Error('timeout');
      if (current.id !== base.id) throw Object.assign(Error('Conflict'), { code: 'version_conflict' });
      current = { ...base, id: randomUUID(), sha256: sha(bytes), byte_size: bytes.length };
      return current;
    },
  };
  const copy = await checkoutProject(api, base.id);
  assert.deepEqual(copy.source, source);
  await assert.rejects(checkoutProject({ ...api, get: async () => ({ ...base, id: randomUUID() }) }, base.id), /INVALID_HANDOFF/);
  await assert.rejects(checkoutProject({ ...api, content: async () => new Response('x') }, base.id), /SOURCE_CHANGED/);
  await assert.rejects(returnProject(api, { ...copy.receipt, project_id: randomUUID() }, source), /INVALID_HANDOFF/);
  const human = Buffer.from('# Human\n');
  await assert.rejects(returnProject(api, copy.receipt, human), /timeout/);
  const saved = await returnProject(api, copy.receipt, human);
  assert.equal(saved.outcome, 'published');
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
  assert.equal((await returnProject(api, copy.receipt, human)).outcome, 'unchanged');
  assert.equal((await returnProject(api, copy.receipt, Buffer.from('# Other'))).outcome, 'conflict');
  current = { ...current, project_id: randomUUID() };
  await assert.rejects(returnProject(api, copy.receipt, source), /INVALID_HANDOFF/);
});

test('editor input checks keep notebook IDs and bytes intact and reject a broken save', async () => {
  const cell = { id: 'x', cell_type: 'code', metadata: {}, source: ['1 + 2'], execution_count: null, outputs: [] };
  const book = cells => Buffer.from(JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells }, null, 2));
  const data = book([cell]);
  const original = sha(data);
  validateSource('report.ipynb', data);
  assert.equal(sha(data), original);
  for (const cells of [[cell, cell], [{ ...cell, id: undefined }], [{ ...cell, outputs: [{ output_type: 'broken' }] }]])
    assert.throws(() => validateSource('report.ipynb', book(cells)), /INVALID_SOURCE/);
  for (const name of ['../README.md', '.cache.md', 'output.tmp.md', 'report.exe', 'x\\y.md'])
    assert.throws(() => validateSource(name, data), /INVALID_SOURCE/);
  for (const content of [Buffer.from([255]), Buffer.from([0]), Buffer.alloc(0)])
    assert.throws(() => validateSource('file.md', content), /INVALID_SOURCE/);
  await assert.rejects(downloadSource(new Response(Buffer.alloc(8 * 1024 ** 2 + 1))), /SOURCE_TOO_LARGE/);
  await assert.rejects(edit('http://remote.invalid', 'synthetic', randomUUID(), '/unused'), /HTTPS/);
});

test('only stable single-link source and receipt files are read from a local directory', async t => {
  const dir = await scratch(t);
  const sub = join(dir, 'one');
  await mkdir(sub);
  const file = join(sub, 'source.md');
  const receipt = join(sub, 'handoff.json');
  const bytes = Buffer.from('before\n');
  await writeFile(file, bytes);
  await writeFile(receipt, '{"version":1}');
  assert.deepEqual(await readReceipt(sub), { version: 1 });
  assert.deepEqual(await stableSource(sub, 'source.md'), bytes);
  await assert.rejects(stableSource(sub, '../source.md'), /INVALID_FILENAME/);
  await link(file, join(dir, 'linked'));
  await assert.rejects(stableSource(sub, 'source.md'), /SAVE_PENDING/);
  await rename(file, join(dir, 'old'));
  await symlink(receipt, file);
  await assert.rejects(stableSource(sub, 'source.md'), /SAVE_PENDING/);
  await rename(receipt, join(dir, 'old.json'));
  await symlink(join(dir, 'old.json'), receipt);
  await assert.rejects(readReceipt(sub), /INVALID_HANDOFF/);
});

test('Ferae CLI prefers a private session file and still recognizes explicit legacy settings', async t => {
  const dir = await scratch(t);
  const file = join(dir, 'session');
  await writeFile(file, 'fixture-current\n', { mode: 0o600 });
  const values = { FERAE_SESSION_FILE: file, FERAE_SESSION: 'fallback', VIBE_SESSION: 'previous',
    VIBE_SESSION_FILE: '', FERAE_ORIGIN: '', VIBE_ORIGIN: 'http://localhost:3000' };
  for (const [key, value] of Object.entries(values)) {
    const prior = process.env[key];
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
    process.env[key] = value;
  }
  assert.equal(cliSession(), 'fixture-current');
  assert.equal(cliSetting('ORIGIN'), '');
  process.env.FERAE_SESSION_FILE = join(dir, 'missing');
  assert.throws(cliSession, /^Error: Cannot read FERAE_SESSION_FILE$/);
  delete process.env.FERAE_SESSION_FILE;
  assert.equal(cliSession(), 'fallback');
  delete process.env.FERAE_SESSION;
  assert.equal(cliSession(), 'previous');
});
