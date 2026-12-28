import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { zipSync } from 'fflate';
import { digest } from '../../server/research/text.js';
import { fixture } from '../domain/database.js';
import { client } from '../agents/platform-client.js';

function bundle(userOnly: boolean) {
  const skill = (name: string) => Buffer.from([
    '---', 'name: ' + name, 'description: Verify research',
    'disable-model-invocation: ' + userOnly, '---', 'Compare the sources.',
  ].join('\n'));
  return Buffer.from(zipSync({ 'skills/cite/SKILL.md': skill('cite'), 'skills/verify/SKILL.md': skill('verify') }));
}

test('a catalog version pins each selected entry per workspace, across mirrors, rollback, removal and reinstall', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { owner, member, app, db, login } = await fixture(t);
  const { checkPin, choices, pinPlugins } = await import('../../server/plugins/skills.js');
  const { request, enable } = client(app, owner);
  const { user } = await client(app, member).request('GET', 'auth/me');
  const folder = await mkdtemp(join(tmpdir(), 'ferae-market-audit-'));
  const previous = process.env.FERAE_PLUGIN_CATALOG_FILE;
  const config = join(folder, 'catalog.json');
  process.env.FERAE_PLUGIN_CATALOG_FILE = config;
  t.after(async () => {
    if (previous === undefined) delete process.env.FERAE_PLUGIN_CATALOG_FILE;
    else process.env.FERAE_PLUGIN_CATALOG_FILE = previous;
    await rm(folder, { recursive: true, force: true });
  });
  const first = bundle(true), second = bundle(false);
  const item = {
    source: 'local', path: 'first.zip', title: 'Research', id: 'research', ecosystem: 'agent-skill',
    version: '1', sha256: digest(first), entry: 'skill:skills/cite',
  };
  const mirror = { ...item, id: 'mirror' };
  const moved = { ...item, sha256: digest(second), path: 'second.zip' };
  const configure = (...sources: typeof item[]) => writeFile(config, JSON.stringify({ schema_version: 1, sources }));
  const preview = (row: typeof item, status = 201, actor = request) =>
    actor('POST', 'plugin-catalog/' + row.id + '/preview', { sha256: row.sha256 }, status);
  const install = (pkg: string) => request('POST', 'plugins', { package_id: pkg }, 201);
  const pin = async (id: string, activate: boolean) => (await pinPlugins(user,
    choices.parse([{ installation_id: id, skills: [{ name: 'cite', activate }] }])))[0];
  await writeFile(join(folder, item.path), first);
  await writeFile(join(folder, moved.path), second);
  await configure(item, mirror);
  const expected = {
    version: item.version, ecosystem: item.ecosystem, entry: item.entry, source: item.source, repo: null, commit: null,
  };
  const check = (seen: object | null, status = 201) => request('POST', 'plugin-catalog/research/preview',
    { sha256: item.sha256, expected: seen }, status);
  for (const stale of [{ version: '2' }, { source: 'https' }, { entry: null }, { entry: 'skill:skills/verify' },
    { ecosystem: 'agent-plugin' }, { repo: 'org/sample' }, { commit: 'a'.repeat(40) }]) {
    assert.equal((await check({ ...expected, ...stale }, 409)).error.code, 'plugin_source_changed');
  }
  for (const invalid of [null, {}, { ...expected, repo: undefined }, { ...expected, url: 'https://unexpected.invalid' }]) {
    await check(invalid, 400);
  }
  assert.equal((await db.query('SELECT * FROM plugin_package_sources')).rowCount, 0);
  assert.equal((await db.query('SELECT * FROM plugin_packages')).rowCount, 0);
  const pkg = await check(expected);
  assert.equal((await preview(mirror)).id, pkg.id);
  const history = async () => (await request('GET', 'plugin-packages/' + pkg.id + '/compatibility')).sources;
  assert.deepEqual((await history()).map((r: { id: string }) => r.id).sort(), ['mirror', 'research']);
  const v1 = await install(pkg.id);
  const old = 'plugins/' + v1.id;
  await enable(old, { version: v1.version, skills: ['cite'] });
  const pin1 = await pin(v1.id, true);
  await assert.rejects(pin(v1.id, false), { code: 'plugin_not_enabled' });

  const sibling = { ...item, entry: 'skill:skills/verify' };
  await configure(sibling);
  await check(expected, 409);
  const otherSkill = await check({ ...expected, entry: sibling.entry });
  assert.notEqual(otherSkill.id, pkg.id);
  assert.equal(otherSkill.source.entry, sibling.entry);
  assert.equal(otherSkill.model.name, 'verify');
  await configure(moved);
  assert.equal((await preview(moved, 409)).error.code, 'plugin_source_changed');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM plugin_packages')).rows[0].n, 2);
  // Another workspace has not pinned this release and learns nothing about ours.
  const workspace = randomUUID(), admin = randomUUID();
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Catalog B')", [workspace]);
  await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Second owner','owner')", [admin, workspace]);
  const secondOwner = client(app, await login(admin));
  const foreign = await preview(moved, 201, secondOwner.request);
  await request('GET', 'plugin-packages/' + foreign.id + '/compatibility', undefined, 404);

  const next = { ...moved, version: '2' };
  await configure(next);
  const updated = await preview(next);
  assert.notEqual(updated.id, pkg.id);
  assert.deepEqual(updated.compatibility.added, ['skill cite']);
  assert.ok(updated.compatibility.diagnostics.some((note: string) => note.includes('模型调用')));
  const v2 = await install(updated.id);
  const current = 'plugins/' + v2.id;
  assert.deepEqual(v2.permissions, {});
  await enable(current, { version: v2.version, skills: ['cite'] });
  const pin2 = await pin(v2.id, false);
  await assert.rejects(checkPin(user, pin1), { code: 'plugin_not_enabled' });

  await configure(item);
  assert.equal((await preview(item)).id, pkg.id);
  const saved = await request('GET', old);
  const rollback = await request('POST', old + '/enable', { version: saved.version, catalog_digest: saved.catalog_digest });
  await assert.rejects(checkPin(user, pin1), { code: 'plugin_grant_changed' });
  await assert.rejects(checkPin(user, pin2), { code: 'plugin_not_enabled' });
  const revived = await pin(v1.id, true);
  await request('DELETE', old, { version: rollback.version });
  const clean = await install(pkg.id);
  assert.notEqual(clean.id, v1.id);
  assert.deepEqual(clean.permissions, {});
  assert.equal(clean.catalog_digest, null);
  assert.equal(clean.state, 'staged');
  await request('POST', 'plugins/' + clean.id + '/enable', {
    version: clean.version, catalog_digest: rollback.catalog_digest,
  }, 409);
  await assert.rejects(pin(clean.id, true), { code: 'plugin_not_enabled' });
  await enable('plugins/' + clean.id, { version: clean.version, skills: ['cite'] });
  await checkPin(user, await pin(clean.id, true));
  await assert.rejects(checkPin(user, revived), { code: 'plugin_not_enabled' });
  assert.equal((await history()).length, 2);
});
