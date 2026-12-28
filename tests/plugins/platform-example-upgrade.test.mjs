// These published releases must remain usable from a shallow public checkout.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { unzipSync, zipSync } from 'fflate';
import { unpackPlugin } from '../../server/plugins/archive.js';
import { normalizeImport } from '../../server/platform/marketplace/normalize.js';
import { fixture } from '../domain/database.js';
import { client } from '../agents/platform-client.js';
import { createCatalog } from './platform-marketplace-catalog.mjs';

const published = {
  csv: 'fbc166016a116118012cf1e238ab0742dbc12fb0a5d6bed269eca80e6babc19d',
  writing: '408911e9c4a826e96e851b30bc1c90414d1eeadcf397d405a8206f875891f024',
  budget: 'a87483cbacf830f59efd3e67f0e6a8d4e1474291a83406a7900a6b0640522ac8',
};
const ids = Object.keys(published);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

async function release(id) {
  const bytes = await readFile(new URL('../fixtures/plugin-upgrade/' + id + '-1.0.1.zip', import.meta.url));
  assert.equal(sha(bytes), published[id], id);
  return bytes;
}

test('the original example archives retain their manifests, workers and package identity', async () => {
  for (const id of ids) {
    const files = await unpackPlugin(await release(id), id + '.zip');
    const manifest = JSON.parse(files.get('plugin.json'));
    assert.equal(manifest.version, '1.0.1');
    assert.equal(manifest.extensions['vibe-domain'].frontend, 'ui/main.js');
    const item = normalizeImport(files);
    assert.deepEqual(item.files, files);
    assert.equal(item.model.name, 'isolated-' + id);
    assert.equal(item.model.version, manifest.version);
    assert.equal(item.model.domain.frontend, 'ui/main.js');
    assert.match(files.get('ui/main.js').toString(), /\bVibe\./u);
  }
});

async function previousCatalog(root, altered = false) {
  const directory = join(root, altered ? 'changed' : 'published');
  await mkdir(directory);
  const sources = [];
  for (const id of ids) {
    let bytes = await release(id);
    const files = unzipSync(bytes);
    const { version } = JSON.parse(Buffer.from(files['plugin.json']));
    if (altered) {
      files['ui/main.js'] = Buffer.concat([files['ui/main.js'], Buffer.from('\n// Modified without a version bump\n')]);
      bytes = zipSync(files, { mtime: new Date(2020, 0, 1) });
      assert.notEqual(sha(bytes), published[id]);
    }
    const path = id + '.zip';
    sources.push({ id, title: id, source: 'local', ecosystem: 'agent-plugin', version, path, sha256: sha(bytes) });
    await writeFile(join(directory, path), bytes);
  }
  const file = join(directory, 'catalog.json');
  await writeFile(file, JSON.stringify({ schema_version: 1, sources }));
  return file;
}

test('the three published demo catalogs upgrade with fresh review and can roll back to pinned workers', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-demo-lock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { app, owner } = await fixture(t);
  const { request, enable } = client(app, owner);
  const { id: project } = await request('POST', 'projects', { title: 'Studio upgrades', visibility: 'private' }, 201);
  const before = await previousCatalog(root);
  const altered = await previousCatalog(root, true);
  const current = await createCatalog(join(root, 'new'), { budget: true });
  const saved = process.env.FERAE_PLUGIN_CATALOG_FILE;
  t.after(() => {
    if (saved === undefined) delete process.env.FERAE_PLUGIN_CATALOG_FILE;
    else process.env.FERAE_PLUGIN_CATALOG_FILE = saved;
  });

  for (const id of ids) await t.test(id, async () => {
    async function preview(file, status = 201) {
      process.env.FERAE_PLUGIN_CATALOG_FILE = file;
      const item = (await request('GET', 'plugin-catalog')).items.find(row => row.id === id);
      const row = JSON.parse(await readFile(file, 'utf8')).sources.find(source => source.id === id);
      assert.equal(item.sha256, row.sha256);
      return request('POST', 'plugin-catalog/' + id + '/preview', { sha256: item.sha256 }, status);
    }
    async function stage(pkg) {
      const install = () => request('POST', 'plugins', { package_id: pkg.id }, 201);
      const staged = await install();
      assert.equal((await install()).id, staged.id);
      assert.deepEqual(staged.permissions, {});
      const path = 'plugins/' + staged.id;
      const frontend = 'projects/' + project + '/' + path + '/frontend';
      const sha256 = pkg.files.find(f => f.path === 'ui/main.js').sha256;
      const grant = { version: staged.version, skills: [], domain: true, frontend: { sha256, tools: [] } };
      return { path, frontend, grant, sha256 };
    }
    const first = await preview(before);
    const old = await stage(first);
    await enable(old.path, old.grant);
    const pin = await request('GET', old.frontend + '/status');
    assert.equal(pin.sha256, old.sha256);
    const version = (await request('POST', old.frontend + '/invoke', {
      ...pin, request: { op: 'save', base_id: null, input_version_ids: [],
        kind: id === 'writing' ? 'markdown' : 'csv', text: 'name,value\nA,24\n' },
    }, 200, { 'idempotency-key': randomUUID() })).version;
    const read = { op: 'read', version_id: version.id };

    // Keep the original release lock even after the operator refreshes the directory.
    await preview(altered, 409);
    assert.deepEqual(await request('GET', old.frontend + '/status'), pin);
    const next = await preview(current);
    assert.equal(next.source.version, next.model.version);
    assert.notEqual(next.source.version, first.source.version);
    assert.notEqual(next.source.sha256, first.source.sha256);
    assert.equal((await preview(current)).id, next.id);
    const updated = await stage(next);
    assert.notEqual(updated.sha256, pin.sha256);
    await request('PUT', updated.path + '/grant', { ...updated.grant, frontend: old.grant.frontend }, 422);
    await enable(updated.path, updated.grant);
    const active = await request('GET', updated.frontend + '/status');
    assert.equal(active.sha256, updated.sha256);
    assert.equal(sha((await request('GET', updated.frontend)).source), updated.sha256);
    assert.deepEqual((await request('POST', updated.frontend + '/invoke', { ...active, request: read })).version, version);

    const former = await request('GET', old.path);
    assert.equal(former.state, 'disabled');
    assert.equal((await preview(before)).id, first.id);
    await request('POST', old.path + '/enable', { version: former.version, catalog_digest: former.catalog_digest });
    const rollback = await request('GET', old.frontend + '/status');
    assert.equal(rollback.sha256, old.sha256);
    assert.notEqual(rollback.grant_revision, pin.grant_revision);
    await request('POST', old.frontend + '/invoke', { ...pin, request: read }, 409);
    assert.equal((await request('POST', old.frontend + '/invoke', { ...rollback, request: read })).text, 'name,value\nA,24\n');
    assert.equal((await request('GET', updated.path)).state, 'disabled');
  });
});
