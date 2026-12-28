// Explicit, public, read-only integration. Requires a disposable PostgreSQL
// database, curl, openssl and normal HTTPS access to Microsoft Learn.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { zipSync } from 'fflate';
import { fixture } from '../domain/database.js';
import { client } from '../agents/platform-client.js';
import { upstream } from './platform-marketplace-catalog.mjs';
import { learn, nativeDiscovery, outboundEnvironment, publicQuery, toolName } from './platform-marketplace-probe.mjs';
import { learnAdapter } from './platform-marketplace-remote-adapter.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const source = upstream.find(item => item.id === 'docs');
const server = 'microsoft-learn';
const nativeOrigin = new URL(learn).origin;
async function originalArchive() {
  const bytes = await readFile('work/platform-upstream/docs.zip').catch(async error => {
    if (error.code !== 'ENOENT') throw error;
    const { stdout } = await promisify(execFile)('curl', [
      '--disable', '--proto', '=https', '--fail', '--silent', '--show-error', '--max-time', '60', '--max-filesize', '67108864',
      'https://codeload.github.com/microsoftdocs/mcp/zip/' + source.commit,
    ], { encoding: 'buffer', maxBuffer: 64 * 1024 ** 2, env: outboundEnvironment() });
    return stdout;
  });
  assert.equal(hash(bytes), source.sha256);
  return bytes;
}

test('official Microsoft Docs package and live Learn search through Ferae consent and a fixed test adapter', async t => {
  await mkdir('work', { recursive: true });
  const root = await mkdtemp('work/marketplace-learn-');
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.DATA_DIR = join(root, 'data');
  const { app, owner, member } = await fixture(t);
  const { request, enable } = client(app, owner);
  const { user } = await client(app, member).request('GET', 'auth/me');
  const { readImport } = await import('../../server/platform/marketplace/entries.js');
  const { choices, pinPlugins } = await import('../../server/plugins/skills.js');
  const { RemoteProvider } = await import('../../server/plugins/remote.js');
  async function upload(bytes) {
    const boundary = randomUUID();
    const payload = Buffer.concat([Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="docs.zip"\r\n' +
      'Content-Type: application/zip\r\n\r\n'), bytes, Buffer.from('\r\n--' + boundary + '--\r\n')]);
    const query = new URLSearchParams({ entry: source.entry, sha256: hash(bytes) });
    return request('POST', 'plugin-catalog/import?' + query, payload, 201,
      { 'content-type': 'multipart/form-data; boundary=' + boundary });
  }
  const original = await originalArchive();
  const raw = await upload(original);
  assert.equal(raw.source.sha256, source.sha256);
  assert.equal(raw.model.tool_servers.length, 1);
  assert.equal(raw.model.tool_servers[0].url.literal, learn);
  const direct = await nativeDiscovery();
  t.diagnostic('native Learn discovery ' + JSON.stringify(direct));
  // Both legs are intentionally distinct. A failure of native discovery never
  // changes a stored endpoint or enables a fallback in Ferae.
  const { origin, url, evidence } = await learnAdapter(t);
  const files = await readImport(original, 'docs.zip');
  const manifest = JSON.parse(files.get('.mcp.json'));
  assert.equal(manifest.mcpServers[server].url, learn);
  manifest.mcpServers[server].url = url;
  files.set('.mcp.json', Buffer.from(JSON.stringify(manifest)));
  const pkg = await upload(Buffer.from(zipSync(Object.fromEntries(files))));
  assert.notEqual(pkg.id, raw.id);
  assert.equal(pkg.model.tool_servers[0].url.literal, url);
  assert.deepEqual(pkg.files.filter(file => file.path !== '.mcp.json'), raw.files.filter(file => file.path !== '.mcp.json'));
  process.env.TOOL_ALLOWED_ORIGINS = origin;
  process.env.TOOL_ALLOWED_PRIVATE_ORIGINS = origin;
  const staged = await request('POST', 'plugins', { package_id: pkg.id }, 201);
  const path = 'plugins/' + staged.id;
  const grant = await request('PUT', path + '/grant', {
    version: staged.version, skills: [], servers: { [server]: { enabled: true } },
  });
  assert.equal(evidence.requests.length, 0);
  const prepared = await request('POST', path + '/prepare', { version: grant.version });
  assert.equal(evidence.catalogs.length, 1);
  const approved = await enable(path, {
    version: prepared.version, skills: [], servers: { [server]: { enabled: true, tools: [toolName] } },
  });
  assert.deepEqual(approved.tools.map(t => t.name), [toolName]);
  assert.equal(evidence.catalogs.length, 2);
  const select = origins => pinPlugins(user, choices.parse([{ installation_id: staged.id,
    confirmed_origins: origins, tools: [{ server, name: toolName }] }]));
  await assert.rejects(select([]), { code: 'plugin_consent_required' });
  await assert.rejects(select([nativeOrigin]), { code: 'plugin_consent_required' });
  assert.equal(evidence.catalogs.length, 2);
  assert.equal(evidence.called, undefined);
  const [pin] = await select([origin]);
  assert.equal(pin.tools[0].origin, origin);
  const provider = new RemoteProvider(user, async () => {});
  const call = query => provider.call(pin, pin.tools[0], { query }, AbortSignal.timeout(30_000), 65536);
  const result = await call(publicQuery);
  assert.ok(!result.error && !result.truncated);
  assert.equal(evidence.catalogs.length, 3);
  assert.equal(evidence.requests.filter(item => item.method === 'tools/list').length, 3);
  assert.equal(hash(result.text), evidence.search.projected_sha256);
  assert.ok(/azure functions/i.test(result.text));
  const count = evidence.requests.length;
  await assert.rejects(call('unapproved'), { code: 'arguments_invalid' });
  await request('POST', path + '/disable', { version: approved.version });
  await assert.rejects(call(publicQuery), { code: 'plugin_not_enabled' });
  assert.equal(evidence.requests.length, count);
  assert.equal(evidence.requests.filter(item => item.method === 'tools/call').length, 1);
  assert.equal(evidence.requests.filter(item => item.type === 'text/event-stream').length, 12);
  t.diagnostic('adapted Learn evidence ' + JSON.stringify(evidence));
});
