// Offline checks for the optional upstream harness. Never replace a user's
// previous mirror or accept stale upstream bytes as a fresh local sample.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { unzipSync } from 'fflate';
import { createCatalog, upstream } from './platform-marketplace-catalog.mjs';

test('local example releases pin the catalog version and exact ZIP under stable source IDs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'catalog-releases-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const catalog = await createCatalog(root, { budget: true });
  const { sources } = JSON.parse(await readFile(catalog, 'utf8'));
  // A workspace that previewed a release cannot accept different bytes at the same version.
  const releases = [
    ['csv', '1.0.2', '07b41c1b96f4d4c852626c88dd3ffaef5dc68230ad1b95fb977ef7a9fc0177aa'],
    ['writing', '1.0.2', 'f31d4bc000cab5e5826cee533dcedbb3f3ed35cd2224ae2ecc68a1acf2ba0253'],
    ['budget', '1.0.2', '97ceb9a3b7138135c922c4b2113821c69bd45b2f89c9223b4ec9aa8466e9d9ae'],
    ['report', '1.0.1', '49d5c75e2bb50133cb00fb5362d47dfd0563bb93452c3c5fbf97a2f4816ff9bf'],
  ];
  for (const [id, version, sha256] of releases) {
    const row = sources.find(source => source.id === id);
    assert.ok(row, id);
    assert.equal(row.version, version, id);
    assert.equal(row.sha256, sha256, id);
    const bytes = await readFile(join(root, row.path));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256, id);
    const manifest = JSON.parse(Buffer.from(unzipSync(bytes)['plugin.json']));
    assert.equal(manifest.name, id === 'report' ? 'skill-report' : 'isolated-' + id);
    assert.deepEqual(Object.keys(manifest.extensions), [id === 'report' ? 'ferae-execution' : 'ferae-domain']);
    assert.equal(manifest.version, version, id);
  }
});

test('catalog refresh separates the local examples from pinned upstream archives', async t => {
  const root = await mkdtemp(join(tmpdir(), 'catalog-revision-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archiveCache = join(root, 'archives'), run = join(root, 'current');
  await mkdir(archiveCache);
  const old = join(archiveCache, 'csv.zip');
  const pinned = join(archiveCache, upstream[0].id + '.zip');
  await writeFile(old, 'previous example');
  await writeFile(pinned, 'wrong archive');
  await assert.rejects(createCatalog(run, { mirror: true, archiveCache }), error =>
    error.code === 'ERR_ASSERTION' && error.expected === upstream[0].sha256);
  assert.equal(await readFile(old, 'utf8'), 'previous example');
  assert.equal(await readFile(pinned, 'utf8'), 'wrong archive');
  await assert.rejects(readFile(join(run, 'catalog.json')), { code: 'ENOENT' });
  const example = await readFile(join(run, 'csv.zip'));
  assert.equal(example.subarray(0, 2).toString(), 'PK');
  await assert.rejects(createCatalog(archiveCache), /Existing mirror differs/);
  assert.equal(await readFile(old, 'utf8'), 'previous example');
  const manifest = await createCatalog(run);
  const original = await readFile(manifest);
  await assert.rejects(createCatalog(run, { budget: true }), /Existing mirror differs/);
  assert.deepEqual(await readFile(manifest), original);
  assert.deepEqual(await readFile(join(run, 'csv.zip')), example);
});
