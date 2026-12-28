import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { zipSync } from 'fflate';
import { pack } from 'tar-stream';
import { connectPluginAdmin, type PluginGrant } from '../../domain-sdk/plugin-admin.js';
import { digest } from '../../server/research/text.js';
import { fixture } from '../domain/database.js';

const fakeKey = 'plugin-cli-invalid-field';
function command(origin: string, user: { origin: string; cookie: string }) {
  const session = user.cookie.slice('ferae_session='.length);
  return async (args: string[], input?: object, rejected?: number | true) => {
    const result = await new Promise<{ failed: boolean; out: string; err: string }>((resolve, reject) => {
      const processCli = execFile(process.execPath, ['--import', 'tsx', 'domain-sdk/plugin-cli.ts', ...args], {
        env: { PATH: process.env.PATH, FERAE_ORIGIN: origin, FERAE_SESSION: session, FERAE_PUBLIC_ORIGIN: user.origin },
      }, (error, out, err) => resolve({ failed: !!error, out, err }));
      processCli.stdin?.on('error', reject);
      processCli.stdin?.end(input && JSON.stringify(input));
    });
    const output = result.out + result.err;
    for (const sensitive of [session, user.cookie, fakeKey]) assert.ok(!output.includes(sensitive));
    assert.equal(result.failed, !!rejected, args[0] + ' ' + result.err);
    if (rejected) {
      assert.equal(result.out, '');
      if (typeof rejected === 'number') assert.ok(result.err.includes('HTTP ' + rejected), result.err);
      return;
    }
    return JSON.parse(result.out);
  };
}

test('SDK and CLI reject ambiguous IDs, secret bindings and non-loopback plaintext before sending', async () => {
  const admin = connectPluginAdmin();
  const bad = { status: 400, code: 'invalid_plugin_input' };
  assert.throws(() => admin.show('../plugins'), bad);
  assert.throws(() => admin.enable(randomUUID(), 1, ''), bad);
  assert.throws(() => admin.enable(randomUUID(), 1, '0'.repeat(64), { id: '../plugins', version: 1 }), bad);
  assert.throws(() => admin.enable(randomUUID(), 1, '0'.repeat(64), { id: randomUUID(), version: 0 }), bad);
  for (const fields of [
    { api_key: fakeKey }, { scripts: true }, { egress_hosts: ['example.invalid'] },
    // Reviewed protocol metadata is supported. A secret value or an arbitrary
    // HTTP header must still be rejected before a request is attempted.
    { servers: { a: { enabled: true, tools: [], auth: { header: 'Authorization', scheme: 'Bearer', value: fakeKey } } } },
    { servers: { a: { enabled: true, tools: [], auth: { header: 'Cookie', scheme: '' } } } },
    { servers: { a: { enabled: true, tools: [], auth: { header: 'Authorization', scheme: 'Basic' } } } },
    { execution: { tools: ['a'], environments: ['workspace'], env: { API_KEY: fakeKey } } },
  ]) {
    const input: PluginGrant = { version: 1, skills: [] };
    assert.throws(() => admin.grant(randomUUID(), Object.assign(input, fields)), bad);
  }
  const insecure = command('http://example.invalid', { origin: 'https://example.invalid', cookie: 'ferae_session=' + randomUUID() });
  await insecure(['catalog'], undefined, true);
});

test('Ferae plugin CLI stages, reviews, upgrades and rolls back over authenticated HTTP with pinned choices', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { owner, member, app, db, login } = await fixture(t);
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const cli = command(origin, owner);
  const sdk = (headers: typeof owner) => connectPluginAdmin({ api: origin + '/api/v1', headers });
  const admin = sdk(owner);
  const dir = await mkdtemp(join(tmpdir(), 'ferae-plugin-cli-'));
  const previous = process.env.FERAE_PLUGIN_CATALOG_FILE;
  const config = join(dir, 'catalog.json');
  process.env.FERAE_PLUGIN_CATALOG_FILE = config;
  t.after(async () => {
    if (previous === undefined) delete process.env.FERAE_PLUGIN_CATALOG_FILE;
    else process.env.FERAE_PLUGIN_CATALOG_FILE = previous;
    await rm(dir, { recursive: true, force: true });
  });
  const skill = (name: string, revision: number) =>
    Buffer.from(['---', 'name: ' + name, 'description: Check sources', '---', 'Review revision ' + revision].join('\n'));
  const zip = Buffer.from(zipSync({
    'skills/check/SKILL.md': skill('check', 1), 'skills/other/SKILL.md': skill('other', 1),
  }));
  const file = join(dir, 'catalog.zip');
  await writeFile(file, zip);
  const row = { source: 'local', path: 'catalog.zip', title: 'Source review', id: 'source-review',
    ecosystem: 'agent-skill', version: '1', sha256: digest(zip), entry: 'skill:skills/check' };
  const configure = (entry: string) => writeFile(config, JSON.stringify({ schema_version: 1, sources: [{ ...row, entry }] }));
  await configure(row.entry);
  await command(origin, member)(['catalog'], undefined, 403);
  assert.equal((await admin.capabilities()).can_manage, true);
  assert.equal((await admin.catalog({ q: 'missing' })).items.length, 0);
  const [selected] = (await cli(['catalog', 'review', 'agent-skill'])).items;
  assert.equal(selected.entry, row.entry);
  assert.equal(selected.path, undefined);
  await configure('skill:skills/other');
  await cli(['preview'], selected, 409);
  assert.equal((await admin.packages()).items.length, 0);
  await configure(row.entry);
  const pkg = await cli(['preview'], selected);
  assert.equal((await admin.preview(selected)).id, pkg.id);
  const entries = (await cli(['inspect', file])).items;
  assert.equal(entries.length, 2);
  const chosen = entries.find((item: { entry: string }) => item.entry === row.entry);
  await cli(['import', file], { ...chosen, sha256: '0'.repeat(64) }, 409);
  assert.equal((await cli(['import', file], chosen)).id, pkg.id);
  const alias = join(dir, 'alias.zip');
  await symlink(file, alias);
  await cli(['upload', alias], undefined, true);
  const review = await cli(['review', pkg.id]);
  assert.deepEqual(review.compatibility.permissions, ['skill check']);
  assert.equal(review.sources.length, 2);
  assert.equal((await admin.list()).items.length, 0);

  const first = await cli(['stage', pkg.id]);
  assert.equal(first.state, 'staged');
  assert.deepEqual(first.permissions, {});
  assert.equal((await admin.stage(pkg.id)).id, first.id);
  const grant = { version: first.version, skills: ['check'] };
  await cli(['grant', first.id], { ...grant, api_key: fakeKey }, 400);
  await cli(['grant', first.id], { ...grant, skills: ['other'] }, 422);
  assert.equal((await admin.show(first.id)).version, first.version);
  const ready = await cli(['grant', first.id], grant);
  assert.equal(ready.state, 'ready');
  assert.equal((await admin.tools(first.id)).catalog_digest, ready.catalog_digest);
  await cli(['grant', first.id], grant, 409);
  await assert.rejects(admin.enable(first.id, ready.version, '0'.repeat(64)), { status: 409 });
  const enable = (i: typeof ready) => cli(['enable', i.id, String(i.version), i.catalog_digest]);
  const on = await enable(ready);
  assert.equal(on.state, 'enabled');
  assert.equal((await sdk(member).show(on.id)).permissions, undefined);

  const tenant = randomUUID(), manager = randomUUID();
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Second')", [tenant]);
  await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Manager','admin')", [manager, tenant]);
  const foreign = await login(manager);
  await command(origin, foreign)(['stage', pkg.id], undefined, 404);
  await assert.rejects(sdk(foreign).show(on.id), { status: 404 });
  await assert.rejects(sdk(foreign).remove(on.id, on.version), { status: 404 });

  const archive = pack();
  archive.entry({ name: 'SKILL.md' }, skill('check', 2));
  archive.finalize();
  const chunks: Buffer[] = [];
  for await (const chunk of archive) chunks.push(Buffer.from(chunk as Uint8Array));
  const path = join(dir, 'next.tar.gz');
  await writeFile(path, gzipSync(Buffer.concat(chunks)));
  const updated = await cli(['upload', path]);
  assert.notEqual(updated.id, pkg.id);
  const next = await admin.stage(updated.id);
  assert.deepEqual(next.permissions, {});
  assert.equal((await admin.show(on.id)).state, 'enabled');
  const accepted = await admin.grant(next.id, { version: next.version, skills: ['check'] });
  const switchArgs = ['enable', accepted.id, String(accepted.version), accepted.catalog_digest!];
  await cli([...switchArgs, 'none'], undefined, 409);
  for (const stale of [{ id: on.id, version: on.version - 1 }, { id: randomUUID(), version: on.version }]) {
    await assert.rejects(admin.enable(accepted.id, accepted.version, accepted.catalog_digest!, stale),
      { status: 409, code: 'plugin_active_changed' });
  }
  assert.deepEqual(await admin.show(accepted.id), accepted);
  const unchanged = await admin.show(on.id);
  assert.equal(unchanged.state, 'enabled');
  assert.equal(unchanged.version, on.version);
  assert.equal(unchanged.grant_revision, on.grant_revision);
  const current = await cli([...switchArgs, on.id, String(on.version)]);
  assert.equal(current.state, 'enabled');
  await assert.rejects(admin.enable(on.id, on.version, on.catalog_digest), { status: 409 });
  const old = await cli(['show', on.id]);
  assert.equal(old.state, 'disabled');
  const rollback = await enable(old);
  assert.equal(rollback.state, 'enabled');
  assert.equal((await admin.show(current.id)).state, 'disabled');
  const off = await cli(['disable', on.id, String(rollback.version)]);
  assert.equal(off.state, 'disabled');
  assert.equal((await cli(['remove', off.id, String(off.version)])).state, 'removed');
  assert.notEqual((await admin.stage(pkg.id)).id, on.id);
  await t.test('two sessions reviewing the same active revision cannot both replace it', async () => {
    const ready = await admin.show(current.id);
    assert.equal(ready.state, 'disabled');
    const active = await cli(['enable', ready.id, String(ready.version), ready.catalog_digest!, 'none']);
    assert.equal(active.state, 'enabled');
    const expected = { id: active.id, version: active.version };
    const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: owner });
    assert.equal(me.statusCode, 200);
    const another = sdk(await login(me.json().user.id));
    async function prepare(client: typeof admin, revision: number) {
      const release = await client.upload(new File([new Uint8Array(skill('check', revision))], 'SKILL.md'));
      const staged = await client.stage(release.id);
      assert.equal(staged.slug, active.slug);
      return client.grant(staged.id, { version: staged.version, skills: ['check'] });
    }
    const [a, b] = await Promise.all([prepare(admin, 3), prepare(another, 4)]);
    const changes = await Promise.allSettled([
      admin.enable(a.id, a.version, a.catalog_digest!, expected),
      another.enable(b.id, b.version, b.catalog_digest!, expected),
    ]);
    const applied = changes.filter(r => r.status === 'fulfilled');
    const refused = changes.filter(r => r.status === 'rejected');
    assert.equal(applied.length, 1);
    assert.equal(refused.length, 1);
    assert.equal(refused[0].reason.code, 'plugin_active_changed');
    assert.equal(refused[0].reason.status, 409);
    const winner = applied[0].value;
    const loser = winner.id === a.id ? b : a;
    assert.deepEqual(await admin.show(loser.id), loser);
    assert.deepEqual(await admin.show(winner.id), winner);
    assert.equal((await admin.show(active.id)).version, active.version + 1);
    assert.deepEqual((await admin.list()).items.filter(item => item.state === 'enabled').map(item => item.id), [winner.id]);
  });
  await t.test('raw OpenCode configurations keep only reviewed server declarations', async () => {
    const contents = '{"mcp":{"docs":{"type":"remote","url":"https://docs.example.org/mcp"}},}';
    for (const name of ['opencode.json', 'opencode.jsonc']) {
      const file = join(dir, name);
      const text = '// reviewed\n' + contents;
      await writeFile(file, text);
      const pkg = await cli(['upload', file]);
      assert.equal(pkg.compatibility.ecosystem, 'opencode');
      assert.equal(pkg.source.sha256, digest(Buffer.from(text)));
      assert.equal(pkg.model.tool_servers, undefined, 'the CLI must not print server declarations');
      assert.equal(pkg.compatibility.permissions.length, 1);
      assert.match(pkg.compatibility.permissions[0], /^https /);
      const reviewed = await admin.review(pkg.id);
      const servers = reviewed.pkg.model.tool_servers;
      assert.ok(Array.isArray(servers));
      assert.equal(servers.length, 1);
      assert.deepEqual(pkg.files.map((f: { path: string }) => f.path), ['.claude-plugin/plugin.json']);
    }
    const unrelated = join(dir, 'application.jsonc');
    await writeFile(unrelated, contents);
    await cli(['upload', unrelated], undefined, true);
    const unsafe = join(dir, 'opencode.jsonc');
    await writeFile(unsafe, '// api_key=' + fakeKey + '\n' + contents);
    await cli(['upload', unsafe], undefined, 422);
  });
});
