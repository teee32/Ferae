import assert from 'node:assert/strict';
import test from 'node:test';
import { zipSync } from 'fflate';
import { compatibility } from '../../server/platform/marketplace/compatibility.js';
import { normalizeImport } from '../../server/platform/marketplace/normalize.js';
import { pluginSchema } from '../../server/plugins/adapters.js';
import { digest } from '../../server/research/text.js';
import { fixture } from '../domain/database.js';
import { mcpFixture } from './mcp-fixture.js';
import { client } from '../agents/platform-client.js';

const json = (value: unknown) => Buffer.from(JSON.stringify(value));

test('program review pins helper bytes, dependency metadata and timeout even with an unchanged entry', () => {
  function build(helper = 'export const n = 1', timeout_ms = 4000, version = '1.0.0') {
    const dep = Buffer.from('inert comparison fixture');
    const tools = [{ name: 'count', runtime: 'node', entry: 'main.js', timeout_ms,
      dependencies: [{ name: 'report', version, path: 'dep.tgz', sha256: digest(dep) }] }];
    const normalized = normalizeImport(new Map([
      ['plugin.json', json({ name: 'sample', $schema: pluginSchema,
        extensions: { 'ferae-execution': { schema_version: 1, tools } } })],
      ['main.js', Buffer.from('import "./helper.js"')], ['helper.js', Buffer.from(helper)], ['dep.tgz', dep],
    ]));
    const files = [...normalized.files].sort(([a], [b]) => a < b ? -1 : 1)
      .map(([path, data]) => ({ path, size: data.length, sha256: digest(data) }));
    const model = normalized.model;
    return { id: 'sample', name: model.name, format: model.format, model, files, digest: digest(json(files)),
      bytes: files.reduce((sum, f) => sum + f.size, 0) };
  }
  const info = { ecosystem: 'agent-plugin' as const, converted: false, diagnostics: [] };
  const previous = { ...build(), permissions: { execution: { tools: ['count'], environments: ['bubblewrap' as const] } } };
  assert.deepEqual(compatibility(build(), info, previous).added, []);
  for (const changed of [build('export const n = 2'), build(undefined, 5000), build(undefined, 4000, '2.0.0')]) {
    const requests = compatibility(changed, info, previous);
    assert.equal(requests.level, 'environment');
    assert.equal(requests.added.length, 1);
    assert.match(requests.added[0], /^execute count node main\.js [0-9a-f]{64}$/);
  }
});

test('actual grants agree with marketplace preflight for HTTPS bindings and reviewed Worker resources', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { owner, app } = await fixture(t);
  const { request, stage, enable } = client(app, owner);
  const server = await mcpFixture(t);
  for (const name of ['TOOL_ALLOWED_ORIGINS', 'TOOL_ALLOWED_PRIVATE_ORIGINS']) {
    const previous = process.env[name];
    process.env[name] = server.origin;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const upload = (url: string, headers: object) => stage(zipSync({
    '.mcp.json': json({ mcpServers: { search: { type: 'http', url, headers } } }),
  }));
  const auth = { header: 'Authorization', scheme: 'Bearer' };
  const authorization = { Authorization: 'Bearer ${TOKEN}' };
  const unsupported = [
    { url: '${ENDPOINT}', headers: {} },
    { url: server.url, headers: { 'X-Feature': '${FEATURE}' } },
    { url: server.url, headers: { ...authorization, 'x-api-key': '${KEY}' } },
    { url: server.url, headers: { 'User-Agent': 'script' } },
    { url: server.url, headers: { 'X-Trace': '' } },
  ];
  for (const { url, headers } of unsupported) {
    const { pkg, path, staged } = await upload(url, headers);
    assert.equal(pkg.compatibility.level, 'unsupported');
    assert.deepEqual(pkg.compatibility.permissions, []);
    assert.deepEqual((await request('GET', 'plugin-packages/' + pkg.id + '/compatibility')).compatibility, pkg.compatibility);
    await request('PUT', path + '/grant', { version: staged.version, skills: [], servers: { search: { enabled: true, auth } } }, 422);
  }
  const secured = await upload(server.url, authorization);
  assert.equal(secured.pkg.compatibility.level, 'configuration');
  assert.ok(secured.pkg.compatibility.permissions.includes('credential search authorization'));
  await request('PUT', secured.path + '/grant', {
    version: secured.staged.version, skills: [], servers: { search: { enabled: true, auth } },
  });
  assert.equal(server.requests.length, 0, 'inspection and grant never contact the server');
  const open = await upload(server.url, { 'X-Scope': 'public' });
  const grant = await request('PUT', open.path + '/grant', {
    version: open.staged.version, skills: [], servers: { search: { enabled: true } },
  });
  const ready = await request('POST', open.path + '/prepare', { version: grant.version });
  await enable(open.path, { version: ready.version, skills: [], servers: { search: { enabled: true, tools: ['search'] } } });
  const calls = server.requests.length;
  assert.ok(calls > 0);
  assert.deepEqual((await upload(server.url, { 'X-Scope': 'public' })).pkg.compatibility.added, []);
  for (const changed of [await upload(server.url + '/v2', { 'X-Scope': 'public' }), await upload(server.url, { 'X-Scope': 'team' })]) {
    assert.equal(changed.pkg.compatibility.added.length, 1);
    assert.ok(changed.pkg.compatibility.added[0].startsWith('https search ' + server.origin + ' '));
  }
  assert.equal(server.requests.length, calls);

  for (const [content, required, allowed] of [
    ['self.onmessage = () => {}', false, true],
    ['\ufeffself.onmessage = () => {}', false, false],
    [';'.repeat(512 * 1024 + 1), false, false],
    ['self.onmessage = () => {}', true, false],
  ] as const) {
    const domain = { schema_version: 1, api_versions: [1], inputs: ['text/csv'], outputs: ['image/svg+xml'],
      tools: [{ name: 'plot', required: false }], capabilities: [{ name: 'disk', required }], frontend: 'worker.js' };
    const { pkg, staged, path } = await stage(zipSync({
      'plugin.json': json({ $schema: pluginSchema, name: 'charts', extensions: { 'ferae-domain': domain } }),
      'worker.js': Buffer.from(content),
    }, { level: 0 }));
    const sha256 = digest(content);
    assert.equal(pkg.compatibility.level, allowed ? 'direct' : 'partial');
    assert.deepEqual(pkg.compatibility.permissions, allowed
      ? ['domain', 'frontend ' + sha256, 'read text/csv', 'tool plot', 'write image/svg+xml'] : ['domain']);
    assert.deepEqual((await request('GET', 'plugin-packages/' + pkg.id + '/compatibility')).compatibility, pkg.compatibility);
    await request('PUT', path + '/grant', {
      version: staged.version, skills: [], domain: true, frontend: { sha256, tools: ['plot'] },
    }, allowed ? 200 : 422);
  }
});
