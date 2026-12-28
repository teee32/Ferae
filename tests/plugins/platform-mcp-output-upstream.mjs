// Manual, read-only integration. A fixed HTTPS test peer replays the SDK's
// four sessions through the existing public-only Learn probe. No configurable
// target, tool, headers, argument, query, or credentials can leave the host.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { zipSync } from 'fflate';
import { connectPluginAdmin } from '../../domain-sdk/plugin-admin.js';
import { fixture } from '../domain/database.js';
import { client } from '../agents/platform-client.js';
import { upstream } from './platform-marketplace-catalog.mjs';
import { learn, learnRequest, nativeDiscovery, protocolVersion, publicQuery, toolName } from './platform-marketplace-probe.mjs';
import { transportServer } from './platform-marketplace-transport-tls.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const source = upstream.find(item => item.id === 'docs');
const server = 'microsoft-learn';
const sequence = ['tools/list', 'tools/list', 'tools/list', 'tools/call'].flatMap(operation =>
  ['server/discover', 'initialize', 'notifications/initialized', operation]);

async function livePeer(t) {
  const path = '/mcp/' + randomUUID();
  const evidence = { methods: [], directories: [] };
  let index = 0;
  const origin = await transportServer(t, async (req, res) => {
    const size = Number(req.headers['content-length']);
    if (req.method !== 'POST' || req.url !== path || !Number.isSafeInteger(size) || size < 1 || size > 16384 ||
        ['cookie', 'origin', 'authorization', 'proxy-authorization', 'x-api-key'].some(k => k in req.headers)) {
      res.writeHead(403); res.end(); return;
    }
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { jsonrpc, method, params, id } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.ok(index < sequence.length && jsonrpc === '2.0' && method === sequence[index]);
      if (method === 'tools/call') {
        assert.equal(params?.name, toolName);
        assert.ok(isDeepStrictEqual(params.arguments, { query: publicQuery }));
      }
      // No local argument, id, cookie, header or metadata enters learnRequest.
      const { response, type, status } = await learnRequest(sequence[index++], controller.signal);
      evidence.methods.push(method);
      if (method === 'notifications/initialized') {
        assert.ok(status === '202' && !response);
        res.writeHead(202); res.end(); return;
      }
      assert.ok(status === '200' && type === 'text/event-stream');
      if (method === 'server/discover') assert.equal(response.error?.code, -32601);
      else assert.ok(response.result && !response.error);
      if (method === 'initialize') assert.equal(response.result.protocolVersion, protocolVersion);
      if (method === 'tools/list') {
        evidence.directories.push(hash(JSON.stringify(response.result.tools)));
        evidence.tools = response.result.tools;
      }
      if (method === 'tools/call') evidence.result = response.result;
      // Re-frame one complete SSE message. Change only the JSON-RPC id.
      res.writeHead(200, { 'content-type': type });
      res.end('event: message\ndata: ' + JSON.stringify({ ...response, id }) + '\n\n');
    } catch {
      res.writeHead(502); res.end();
    }
  });
  return { origin, url: origin + path, evidence };
}

test('Ferae reviews the full live Learn catalog and receives the complete output of one fixed public search', async t => {
  assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
  const bytes = await readFile('work/platform-upstream/docs.zip');
  assert.equal(hash(bytes), source.sha256);
  const root = await mkdtemp('work/learn-output-');
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.DATA_DIR = join(root, 'data');
  const { app, owner, member } = await fixture(t);
  const { readImport } = await import('../../server/platform/marketplace/entries.js');
  const { choices, pinPlugins } = await import('../../server/plugins/skills.js');
  const { RemoteProvider } = await import('../../server/plugins/remote.js');
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const admin = connectPluginAdmin({ api, headers: owner });
  const upload = data => admin.importEntry(new File([data], 'docs.zip'), { entry: source.entry, sha256: hash(data) });
  const original = await upload(bytes);
  assert.equal(original.model.tool_servers[0].url.literal, learn);
  t.diagnostic('Ferae direct discovery ' + JSON.stringify(await nativeDiscovery()));
  const { origin, url, evidence } = await livePeer(t);
  const files = await readImport(bytes, 'docs.zip');
  const config = JSON.parse(files.get('.mcp.json'));
  assert.equal(config.mcpServers[server].url, learn);
  config.mcpServers[server].url = url;
  files.set('.mcp.json', Buffer.from(JSON.stringify(config)));
  const revised = await upload(zipSync(Object.fromEntries(files)));
  assert.notEqual(revised.id, original.id);
  const unchanged = pkg => pkg.files.filter(item => item.path !== '.mcp.json');
  assert.deepEqual(unchanged(revised), unchanged(original));
  process.env.TOOL_ALLOWED_ORIGINS = process.env.TOOL_ALLOWED_PRIVATE_ORIGINS = origin;
  const staged = await admin.stage(revised.id);
  const grant = (version, tools) => admin.grant(staged.id, { version, skills: [], servers: { [server]: { enabled: true, tools } } });
  const pending = await grant(staged.version, []);
  assert.deepEqual(evidence.methods, []);
  const prepared = await admin.prepare(staged.id, pending.version);
  assert.equal(evidence.directories.length, 1);
  const { items } = await admin.tools(staged.id);
  assert.equal(items.length, 3);
  for (const { name, description, inputSchema, outputSchema } of evidence.tools) {
    const pinned = items.find(row => row.name === name);
    assert.equal(pinned.description, description);
    assert.deepEqual(pinned.inputSchema, inputSchema);
    assert.deepEqual(pinned.outputSchema, outputSchema);
  }
  const ready = await grant(prepared.version, [toolName]);
  const active = await admin.enable(staged.id, ready.version, ready.catalog_digest);
  assert.equal(evidence.directories.length, 2);
  const reader = client(app, member);
  const { user } = await reader.request('GET', 'auth/me');
  const visible = await reader.request('GET', 'plugins/' + staged.id);
  assert.deepEqual(visible.tools.map(x => x.name), [toolName]);
  const select = (origins, name = toolName) => pinPlugins(user, choices.parse([{ installation_id: staged.id,
    confirmed_origins: origins, tools: [{ server, name }] }]));
  await assert.rejects(select([]), { code: 'plugin_consent_required' });
  await assert.rejects(select([new URL(learn).origin]), { code: 'plugin_consent_required' });
  await assert.rejects(select([origin], 'microsoft_docs_fetch'), { code: 'plugin_not_enabled' });
  const [pin] = await select([origin]);
  const provider = new RemoteProvider(user, async () => {});
  const call = query => provider.call(pin, pin.tools[0], { query }, AbortSignal.timeout(30_000), 65536);
  const answer = await call(publicQuery);
  assert.ok(!answer.truncated && !answer.error);
  const { content, structuredContent } = evidence.result;
  assert.equal(content.length, 1);
  assert.equal(content[0].type, 'text');
  const text = content[0].text;
  assert.ok(isDeepStrictEqual(JSON.parse(text), structuredContent));
  assert.ok(structuredContent.results.length && /azure functions/i.test(text));
  const structured = JSON.stringify(structuredContent);
  assert.equal(hash(answer.text), hash(text + '\n' + structured));
  await assert.rejects(call(null), { code: 'arguments_invalid' });
  await admin.disable(staged.id, active.version);
  await assert.rejects(call(publicQuery), { code: 'plugin_not_enabled' });
  assert.deepEqual(evidence.methods, sequence);
  assert.equal(new Set(evidence.directories).size, 1);
  t.diagnostic(JSON.stringify({ methods: evidence.methods.length, directories: evidence.directories, tools: items.length,
    rows: structuredContent.results.length, text_sha256: hash(text), text_bytes: Buffer.byteLength(text),
    structured_sha256: hash(structured), structured_bytes: Buffer.byteLength(structured),
    result_sha256: hash(answer.text), result_bytes: Buffer.byteLength(answer.text) }));
});
