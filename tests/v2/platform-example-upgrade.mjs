// Optional upgrade rehearsal. Needs a non-shallow checkout of the two demo
// releases and a disposable Reading database. Git supplies file bytes only.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { zipSync } from 'fflate';
import { fixture } from '../domain/database.js';
import { client } from './platform-client.js';
import { createCatalog } from './platform-marketplace-catalog.mjs';

const original = '2964e615e2d04bf1c5a15d3b219acb07d9b98b0e';
const changed = 'c438b8a81eb21b3072a73f5070795e4aafa8d1c7';
const ids = ['csv', 'writing', 'budget'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

async function legacyCatalog(root, commit) {
  const directory = join(root, commit);
  await mkdir(directory);
  const sources = [];
  for (const id of ids) {
    const names = ['plugin.json', ...(id === 'budget' ? ['NOTICE.txt', 'UPSTREAM-LICENSE.txt'] : []), 'ui/main.js'];
    const files = Object.fromEntries(names.map(name => [name,
      execFileSync('git', ['cat-file', 'blob', commit + ':domain-sdk/examples/isolated-' + id + '/' + name])]));
    const version = JSON.parse(files['plugin.json']).version;
    assert.equal(version, '1.0.0');
    const bytes = zipSync(files, { mtime: new Date(2020, 0, 1) });
    const path = id + '.zip';
    sources.push({ id, title: id, source: 'local', ecosystem: 'agent-plugin', version, path, sha256: sha(bytes) });
    await writeFile(join(directory, path), bytes);
  }
  const file = join(directory, 'catalog.json');
  await writeFile(file, JSON.stringify({ schema_version: 1, sources }));
  return file;
}

test('the three published demo catalogs upgrade with fresh review and can roll back to pinned workers', async t => {
  assert.equal(process.env.VIBE_INTEGRATION_TESTS, '1');
  const root = await mkdtemp(join(tmpdir(), 'reading-demo-lock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { app, owner } = await fixture(t);
  const { request, enable } = client(app, owner);
  const { id: project } = await request('POST', 'projects', { title: 'Studio upgrades', visibility: 'private' }, 201);
  const before = await legacyCatalog(root, original);
  const altered = await legacyCatalog(root, changed);
  const current = await createCatalog(join(root, 'new'), { budget: true });
  const saved = process.env.VIBE_PLUGIN_CATALOG_FILE;
  t.after(() => {
    if (saved === undefined) delete process.env.VIBE_PLUGIN_CATALOG_FILE;
    else process.env.VIBE_PLUGIN_CATALOG_FILE = saved;
  });

  for (const id of ids) await t.test(id, async () => {
    async function preview(file, status = 201) {
      process.env.VIBE_PLUGIN_CATALOG_FILE = file;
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
