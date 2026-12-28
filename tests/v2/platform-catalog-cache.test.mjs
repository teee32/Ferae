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
    ['csv', '1.0.1', 'fbc166016a116118012cf1e238ab0742dbc12fb0a5d6bed269eca80e6babc19d'],
    ['writing', '1.0.1', '408911e9c4a826e96e851b30bc1c90414d1eeadcf397d405a8206f875891f024'],
    ['budget', '1.0.1', 'a87483cbacf830f59efd3e67f0e6a8d4e1474291a83406a7900a6b0640522ac8'],
  ];
  for (const [id, version, sha256] of releases) {
    const row = sources.find(source => source.id === id);
    assert.ok(row, id);
    assert.equal(row.version, version, id);
    assert.equal(row.sha256, sha256, id);
    const bytes = await readFile(join(root, row.path));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256, id);
    const manifest = JSON.parse(Buffer.from(unzipSync(bytes)['plugin.json']));
    assert.equal(manifest.name, 'isolated-' + id);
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
