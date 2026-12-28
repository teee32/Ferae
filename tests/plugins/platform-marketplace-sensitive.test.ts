import assert from 'node:assert/strict';
import test from 'node:test';
import { zipSync } from 'fflate';
import { normalizeImport } from '../../server/platform/marketplace/normalize.js';
import { digest } from '../../server/research/text.js';
import { fixture } from '../domain/database.js';
import { client } from '../agents/platform-client.js';

const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const canary = 'catalog-synthetic-only';
const skill = Buffer.from('---\nname: chosen\ndescription: Check notes\n---\nRead the notes.');
const invalid = { statusCode: 422, code: 'plugin_package_invalid' };
function market(secret: string, scoped = false) {
  const root = scoped ? 'picked/' : '';
  return new Map([
    ['.claude-plugin/marketplace.json', json({ plugins: [
      { name: 'chosen', source: './' + root, strict: false, skills: ['./skills/chosen'] },
      { name: 'disabled', source: './', headers: { Authorization: 'Bearer ' + secret } },
    ] })],
    [root + 'skills/chosen/SKILL.md', skill],
  ]);
}
function app(secret: string, path = '.app.json') {
  return new Map([
    ['.codex-plugin/plugin.json', json({ name: 'example', apps: './' + path })],
    [path, json({ apps: { optional: { client_secret: secret } } })],
    ['skills/chosen/SKILL.md', skill],
  ]);
}

test('retained companion manifests use the existing credential checks without following external references', () => {
  assert.throws(() => normalizeImport(market(canary), undefined, 'claude:chosen'), invalid);
  const scoped = normalizeImport(market(canary, true), undefined, 'claude:chosen');
  assert.equal(scoped.model.skills[0].name, 'chosen');
  assert.ok(![...scoped.files.values()].some(bytes => bytes.includes(canary)));
  const referenced = market('${MANUAL_KEY}');
  referenced.set('.claude-plugin/marketplace.json', json({ metadata: { pluginRoot: './plugins' }, plugins: [
    { name: 'chosen', source: './', strict: false, skills: ['./skills/chosen'] },
    { name: 'other', source: 'other', mcpServers: './service.json' },
  ] }));
  referenced.set('plugins/other/service.json', json({ mcpServers: {
    unused: { headers: { Authorization: 'Bearer ' + canary } },
  } }));
  assert.throws(() => normalizeImport(referenced, undefined, 'claude:chosen'), invalid);
  const manual = normalizeImport(market('${MANUAL_KEY}'), undefined, 'claude:chosen');
  assert.equal(manual.model.skills.length, 1);
  assert.equal(manual.model.tool_servers.length, 0);
  for (const path of ['.app.json', 'settings/local-apps.json']) {
    assert.throws(() => normalizeImport(app(canary, path)), invalid);
    const approved = normalizeImport(app('${user_config.client_secret}', path));
    assert.equal(approved.model.skills.length, 1);
    assert.equal(approved.model.tool_servers.length, 0);
  }
  for (const [path, data] of [
    ['.agents/plugins/marketplace.json', { plugins: [{ headers: { 'X-API-Key': canary } }] }],
    ['.agents/plugins/api_marketplace.json', { plugins: [{ access_token: canary }] }],
    ['examples/other/.mcp.json', { mcpServers: { local: { env: { API_KEY: canary } } } }],
    ['unused/.app.json', { userConfig: { auth_token: { default: canary } } }],
  ] as const) {
    const files = app('{env:CLIENT_SECRET}');
    files.set(path, json(data));
    assert.throws(() => normalizeImport(files), invalid);
  }
});

test('catalog inspection and selection never archive or echo recognized companion credentials', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { owner, app: service, db } = await fixture(t);
  const { request } = client(service, owner);
  const upload = (url: string, zip: Buffer, status: number) => request('POST', url, Buffer.concat([
    Buffer.from('--catalog\r\nContent-Disposition: form-data; name="file"; filename="package.zip"\r\n\r\n'),
    zip, Buffer.from('\r\n--catalog--\r\n'),
  ]), status, { 'content-type': 'multipart/form-data; boundary=catalog' });
  const archive = Buffer.from(zipSync(Object.fromEntries(market(canary))));
  const inspected = await upload('plugin-catalog/inspect', archive, 200);
  assert.equal(inspected.items.find((r: { entry: string }) => r.entry === 'claude:disabled').level, 'refused');
  assert.ok(!JSON.stringify(inspected).includes(canary));
  for (const result of [
    await upload('plugin-catalog/import?entry=claude%3Achosen&sha256=' + digest(archive), archive, 422),
    await upload('plugin-packages', Buffer.from(zipSync(Object.fromEntries(app(canary)))), 422),
  ]) {
    assert.equal(result.error.code, 'plugin_package_invalid');
    assert.ok(!JSON.stringify(result).includes(canary));
  }
  assert.equal((await db.query('SELECT * FROM plugin_packages')).rowCount, 0);
  assert.equal((await db.query('SELECT * FROM plugin_package_sources')).rowCount, 0);
  assert.equal((await db.query('SELECT * FROM plugin_installations')).rowCount, 0);
});
