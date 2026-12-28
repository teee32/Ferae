import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { link, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { zipSync } from 'fflate';
import { pluginSchema } from '../../server/plugins/adapters.js';
import { agent11 } from '../../server/platform/marketplace/convert.js';
import { digest } from '../../server/research/text.js';
import { fixture } from '../domain/database.js';
import { client } from '../agents/platform-client.js';
import { mcpFixture } from './mcp-fixture.js';

function archive(version: string, name = 'review-methods', $schema = pluginSchema) {
  const files: Record<string, Buffer> = {
    'plugin.json': Buffer.from(JSON.stringify({ $schema, name, version })),
    'skills/cite/SKILL.md': Buffer.from('---\nname: cite\ndescription: Verify citations\n---\nVerify the paper.'),
  };
  if (version === '2') files['skills/verify/SKILL.md'] = Buffer.from('---\nname: verify\ndescription: Verify source\n---\nVerify data.');
  return Buffer.from(zipSync(files));
}

test('catalog locks, rollback, upgrade permission delta, legacy history and scoped package imports', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { app, db, owner, member, login } = await fixture(t);
  const { request, enable } = client(app, owner);
  const restricted = client(app, member);
  const workspace = randomUUID(), foreign = randomUUID();
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Other tenant')", [workspace]);
  await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Other owner','owner')", [foreign, workspace]);
  const other = client(app, await login(foreign));
  const path = 'plugin-catalog';
  const file = join(root, 'catalog.json');
  const old = process.env.FERAE_PLUGIN_CATALOG_FILE;
  delete process.env.FERAE_PLUGIN_CATALOG_FILE;
  t.after(() => { if (old == null) delete process.env.FERAE_PLUGIN_CATALOG_FILE; else process.env.FERAE_PLUGIN_CATALOG_FILE = old; });
  assert.deepEqual((await request('GET', path)).items, []);
  process.env.FERAE_PLUGIN_CATALOG_FILE = file;
  process.env.PLUGINS_ENABLED = 'false';
  await request('GET', path, undefined, 409);
  process.env.PLUGINS_ENABLED = 'true';
  await restricted.request('GET', path, undefined, 403);
  await request('GET', path, undefined, 503);
  async function configure(sources: object[]) {
    await writeFile(file, JSON.stringify({ schema_version: 1, sources }));
  }
  const first = archive('1'), second = archive('2');
  const a = { source: 'local', path: 'one.zip', title: 'First', id: 'first', ecosystem: 'agent-plugin',
    version: '1', sha256: digest(first) };
  const b = { ...a, path: 'two.zip', title: 'Second', id: 'second', version: '2', sha256: digest(second) };
  await configure([a, a]);
  await request('GET', path, undefined, 503);
  await configure([{ ...a, path: '../one.zip' }]);
  await request('GET', path, undefined, 503);
  await writeFile(join(root, a.path), first);
  await writeFile(join(root, b.path), second);
  await symlink(join(root, a.path), join(root, 'alias.zip'));
  await link(join(root, a.path), join(root, 'link.zip'));
  await configure([a, b, { ...a, id: 'alias', path: 'alias.zip' }]);
  const filtered = await request('GET', path + '?q=FIRST&ecosystem=agent-plugin');
  assert.equal(filtered.items[0].path, undefined);
  assert.equal(filtered.items.length, 2);
  assert.equal((await request('GET', path + '?ecosystem=codex-plugin')).items.length, 0);
  await request('GET', path + '?ecosystem=other', undefined, 400);
  const preview = (item: typeof a, status = 201) => request('POST', path + '/' + item.id + '/preview', { sha256: item.sha256 }, status);
  await preview({ ...a, id: 'alias' }, 403);
  await preview(a, 403);
  await rm(join(root, 'link.zip'));
  await preview({ ...a, id: 'missing' }, 404);
  await preview({ ...a, sha256: b.sha256 }, 409);
  await request('POST', path + '/first/preview', { sha256: a.sha256, url: 'https://unapproved.invalid/' }, 400);
  await restricted.request('POST', path + '/first/preview', { sha256: a.sha256 }, 403);
  const [p1, same] = await Promise.all([preview(a), preview(a)]);
  assert.equal(p1.id, same.id);
  assert.equal(p1.source.sha256, a.sha256);
  assert.equal(p1.compatibility.level, 'direct');
  assert.deepEqual(p1.compatibility.added, ['skill cite']);
  assert.equal((await db.query('SELECT * FROM plugin_package_sources')).rowCount, 1);
  assert.equal((await db.query('SELECT * FROM plugin_installations')).rowCount, 0);
  const info = 'plugin-packages/' + p1.id + '/compatibility';
  await restricted.request('GET', info, undefined, 403);
  await other.request('GET', info, undefined, 404);
  await configure([{ ...a, version: 'different-same-source' }]);
  await preview(a, 409);
  assert.equal((await request('GET', info)).sources[0].version, a.version);
  await configure([a, b]);
  const install = (id: string) => request('POST', 'plugins', { package_id: id }, 201);
  const v1 = await install(p1.id);
  assert.equal((await install(p1.id)).id, v1.id);
  const oldPath = 'plugins/' + v1.id;
  const oldActive = await enable(oldPath, { version: v1.version, skills: ['cite'] });
  const p2 = await preview(b);
  assert.deepEqual(p2.compatibility.added, ['skill verify']);
  assert.equal((await request('GET', oldPath)).state, 'enabled');
  const v2 = await install(p2.id);
  const newPath = 'plugins/' + v2.id;
  assert.deepEqual(v2.permissions, {});
  await request('POST', newPath + '/enable', { version: v2.version, catalog_digest: oldActive.catalog_digest }, 409);
  const fresh = await enable(newPath, { version: v2.version, skills: ['cite', 'verify'] });
  assert.equal(fresh.state, 'enabled');
  const saved = await request('GET', oldPath);
  assert.equal(saved.state, 'disabled');
  await request('POST', oldPath + '/enable', { version: saved.version, catalog_digest: saved.catalog_digest });
  assert.equal((await request('GET', newPath)).state, 'disabled');
  assert.equal((await request('GET', oldPath)).state, 'enabled');
  await writeFile(join(root, a.path), second);
  await preview(a, 409);
  assert.equal((await request('GET', info)).sources[0].sha256, a.sha256);
  async function upload(url: string, bytes: Buffer, status: number) {
    const data = Buffer.concat([Buffer.from('--files\r\nContent-Disposition: form-data; name="file"; filename="demo.zip"\r\n' +
      'Content-Type: application/zip\r\n\r\n'), bytes, Buffer.from('\r\n--files--\r\n')]);
    return request('POST', url, data, status, { 'content-type': 'multipart/form-data; boundary=files' });
  }
  assert.equal((await upload('plugin-packages', first, 201)).id, p1.id);
  const sources = (await request('GET', info)).sources;
  assert.deepEqual(sources.map((s: { source: string }) => s.source).sort(), ['local','upload']);
  // Simulate a package from before migration 052. No invented source or grant.
  await db.query('DELETE FROM plugin_package_sources WHERE package_id=$1', [p1.id]);
  const legacy = await request('GET', info);
  assert.equal(legacy.compatibility.level, 'direct');
  assert.equal(legacy.sources.length, 0);
  const marketplace = Buffer.from(zipSync({
    '.claude-plugin/marketplace.json': Buffer.from(JSON.stringify({
      name: 'demo', plugins: [{ name: 'notes', source: './tools/notes' }],
    })),
    'tools/notes/skills/list/SKILL.md': Buffer.from('---\nname: list\ndescription: Show notes\n---\nSee notes.'),
  }));
  const pending = (await upload(path + '/inspect', marketplace, 200)).items[0];
  assert.equal(pending.entry, 'claude:notes');
  const select = path + '/import?entry=' + encodeURIComponent(pending.entry) + '&sha256=' + pending.sha256;
  await upload(select, second, 409);
  const imported = await upload(select, marketplace, 201);
  assert.deepEqual(imported.model.skills.map((s: { name: string }) => s.name), ['list']);
  assert.equal(imported.source.entry, pending.entry);
  const disabled = await request('GET', newPath);
  await request('DELETE', newPath, { version: disabled.version });
  await request('GET', newPath, undefined, 404);
  assert.equal((await request('GET', 'plugin-packages/' + p2.id + '/compatibility')).sources[0].sha256, b.sha256);

  // The same upstream id can publish a new archive. A portable dotted
  // plugin must never replace the conventional dashed package above.
  const dottedV1 = archive('1', 'review.methods');
  const dottedV2 = archive('2', 'review.methods', agent11);
  async function publish(bytes: Buffer, version: string) {
    const item = { ...a, id: 'portable', path: 'portable.zip', sha256: digest(bytes), version };
    await writeFile(join(root, item.path), bytes);
    await configure([item]);
    return preview(item);
  }
  const portable1 = await publish(dottedV1, '1');
  assert.equal(portable1.compatibility.level, 'converted');
  assert.notEqual(portable1.name, p1.name);
  const install1 = await install(portable1.id);
  const path1 = 'plugins/' + install1.id;
  await enable(path1, { version: install1.version, skills: ['cite'] });
  const portable2 = await publish(dottedV2, '2');
  assert.equal(portable1.name, portable2.name);
  assert.equal(portable1.source.id, portable2.source.id);
  assert.notEqual(portable1.source.sha256, portable2.source.sha256);
  assert.deepEqual(portable2.compatibility.added, ['skill verify']);
  const install2 = await install(portable2.id);
  const path2 = 'plugins/' + install2.id;
  await enable(path2, { version: install2.version, skills: ['cite', 'verify'] });
  const prior = await request('GET', path1);
  assert.equal(prior.state, 'disabled');
  assert.equal((await request('GET', oldPath)).state, 'enabled');
  await request('POST', path1 + '/enable', { version: prior.version, catalog_digest: prior.catalog_digest });
  assert.equal((await request('GET', path1)).state, 'enabled');
  assert.equal((await request('GET', path2)).state, 'disabled');
  assert.equal((await request('GET', oldPath)).state, 'enabled');

  // Use the stock Ferae HTTPS connector and its private test endpoint.
  // This checks the Registry conversion and grant boundary, not third-party availability.
  const endpoint = await mcpFixture(t);
  const previous = [process.env.TOOL_ALLOWED_ORIGINS, process.env.TOOL_ALLOWED_PRIVATE_ORIGINS];
  t.after(() => {
    for (const [index, key] of ['TOOL_ALLOWED_ORIGINS', 'TOOL_ALLOWED_PRIVATE_ORIGINS'].entries()) {
      if (previous[index] == null) delete process.env[key]; else process.env[key] = previous[index];
    }
  });
  process.env.TOOL_ALLOWED_ORIGINS = endpoint.origin;
  process.env.TOOL_ALLOWED_PRIVATE_ORIGINS = endpoint.origin;
  const registry = Buffer.from(zipSync({ 'server.json': Buffer.from(JSON.stringify({
    name: 'org.example/search', version: '1.2.3', remotes: [{ type: 'streamable-http', url: endpoint.url }],
  })) }));
  const mcp = await upload('plugin-packages', registry, 201);
  const staged = await install(mcp.id);
  const remote = 'plugins/' + staged.id;
  const granted = await request('PUT', remote + '/grant', {
    version: staged.version, skills: [], servers: { 'remote-1': { enabled: true } },
  });
  assert.equal(endpoint.requests.length, 0);
  const prepared = await request('POST', remote + '/prepare', { version: granted.version });
  const binding = await enable(remote, {
    version: prepared.version, skills: [], servers: { 'remote-1': { enabled: true, tools: ['search'] } },
  });
  assert.equal(binding.tools[0].name, 'search');
  const { user } = await restricted.request('GET', 'auth/me');
  const { choices, pinPlugins } = await import('../../server/plugins/skills.js');
  const { RemoteProvider } = await import('../../server/plugins/remote.js');
  const selectTools = (origins: string[]) => pinPlugins(user, choices.parse([{ installation_id: staged.id,
    confirmed_origins: origins, tools: [{ server: 'remote-1', name: 'search' }] }]));
  await assert.rejects(selectTools([]), { code: 'plugin_consent_required' });
  const [pin] = await selectTools([endpoint.origin]);
  const transport = new RemoteProvider(user, async () => {});
  const run = () => transport.call(pin, pin.tools[0], { query: 'Sample input' }, AbortSignal.timeout(10_000), 65536);
  assert.equal((await run()).text, 'Unverified result');
  assert.equal(endpoint.requests.filter(item => item.method === 'tools/call').length, 1);
  await request('POST', remote + '/disable', { version: binding.version });
  await assert.rejects(run(), { code: 'plugin_not_enabled' });
  assert.equal(endpoint.requests.filter(item => item.method === 'tools/call').length, 1);
});
