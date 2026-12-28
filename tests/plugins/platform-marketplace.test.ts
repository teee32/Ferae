import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import test from 'node:test';
import { zipSync } from 'fflate';
import { pluginSchema } from '../../server/plugins/adapters.js';
import { agent11 } from '../../server/platform/marketplace/convert.js';
import { listEntries, readImport } from '../../server/platform/marketplace/entries.js';
import { normalizeImport } from '../../server/platform/marketplace/normalize.js';
import { allowedAddress, bounded, retrieve, type Source } from '../../server/platform/marketplace/sources.js';
import { digest } from '../../server/research/text.js';

const tree = (files: Record<string, unknown>) => new Map(Object.entries(files).map(([path, item]) =>
  [path, Buffer.from(typeof item === 'string' ? item : JSON.stringify(item))] as const));
const invalid = { statusCode: 422, code: 'plugin_package_invalid' };
const skill = (name: string) => '---\nname: ' + name + '\ndescription: Test method\n---\nCheck the sources.';

test('Agent Plugins 1.1 metadata, MCP isolation, hooks and deterministic names retain the exact original bytes', () => {
  const manifest = { $schema: agent11, name: 'lab.v1', version: '3.1', displayName: 'Lab', unexpected: 'noop' };
  const files = tree({
    'plugin.json': manifest, 'skills/cite/SKILL.md': skill('cite'), 'hooks.json': { shell: 'must never execute' },
    'mcp.json': { $schema: agent11.replace('plugin.', 'mcp.'), mcpServers: {
      search: { type: 'streamable-http', url: 'https://search.invalid/mcp' },
      bad: { type: 'stdio', args: [1] },
      local: { type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/main.js'], cwd: '${PLUGIN_ROOT}' },
    } },
    'main.js': 'throw new Error("must not execute")',
  });
  const converted = normalizeImport(files);
  assert.match(converted.model.name, /^lab-v1-[a-f0-9]+$/);
  assert.equal(converted.model.spec_version, '1.1.0');
  const v1 = { $schema: pluginSchema, name: manifest.name };
  const first = normalizeImport(tree({ 'plugin.json': v1 }));
  assert.equal(first.model.spec_version, '1.0.0');
  assert.equal(first.model.name, converted.model.name);
  const aliases = ['lab-v1', 'lab.v1', 'lab.-v1', 'lab-.v1', 'lab-.-v1'];
  const distinct = aliases.map(name => normalizeImport(tree({ 'plugin.json': { ...v1, name } })).model.name);
  assert.equal(new Set(distinct).size, aliases.length);
  assert.equal(distinct[0], 'lab-v1');
  assert.match(distinct[1], /^lab-v1-[a-f0-9]{24}$/);
  assert.deepEqual(JSON.parse(first.files.get('plugin.json')!.toString()), v1);
  assert.throws(() => normalizeImport(tree({ 'plugin.json': { ...v1, unknown: true } })), invalid);
  assert.deepEqual(converted.model.skills.map(s => s.name), ['cite']);
  assert.deepEqual(converted.model.tool_servers.map(s => s.name), ['local','search']);
  assert.equal(converted.model.execution?.tools[0].entry, 'main.js');
  assert.deepEqual(converted.files, files);
  assert.ok(converted.diagnostics.some(note => note.includes('hooks.json')));
  assert.ok(converted.diagnostics.some(note => note.includes('unexpected')));
  assert.ok(converted.diagnostics.some(note => note.includes('bad')));
  const broken = normalizeImport(new Map([...files, ['mcp.json', Buffer.from('{}')]]));
  assert.equal(broken.model.tool_servers.length, 0);
  assert.equal(broken.model.skills.length, 1);
  for (const patch of [{ name: 'foo..bar' }, { description: 123 }, { author: { token: 'secret' } }, { $schema: 'https://unknown.invalid' }]) {
    assert.throws(() => normalizeImport(tree({ 'plugin.json': { ...manifest, ...patch }, 'skills/cite/SKILL.md': skill('cite') })), invalid);
  }
});

test('Claude marketplace indexes never execute helpers, choose remote targets, traverse paths or absorb sibling skills', async () => {
  const contents = tree({
    'repo/.claude-plugin/marketplace.json': { name: 'examples', metadata: { pluginRoot: './plugins' }, plugins: [
      { name: 'suite', source: './', strict: false, skills: ['./skills/first'] },
      { name: 'small', source: 'small' },
      { name: 'escape', source: './../not-local' },
      { name: 'remote', source: { source: 'github', repo: 'someone/example' } },
      { name: 'installer', source: { source: 'command', command: 'false' } },
      { name: 'headers', source: './', headersHelper: 'false' },
    ] },
    'repo/skills/first/SKILL.md': skill('first'), 'repo/skills/other/SKILL.md': skill('other'),
    'repo/plugins/small/.claude-plugin/plugin.json': { name: 'small', version: '1.2.3' },
    'repo/plugins/small/commands/info.md': 'Show information',
  });
  const archive = Buffer.from(zipSync(Object.fromEntries(contents)));
  const files = await readImport(archive, 'input.zip');
  const rows = listEntries(files, digest(archive));
  assert.equal(rows.find(r => r.title === 'remote')?.level, 'unsupported');
  assert.deepEqual(rows.filter(r => r.level === 'refused').map(r => r.title), ['escape','installer','headers']);
  assert.throws(() => normalizeImport(files), invalid);
  for (const entry of ['claude:escape','claude:remote','claude:installer','claude:headers','skill:../first','unknown']) {
    assert.throws(() => normalizeImport(files, undefined, entry), invalid);
  }
  const { model, files: subset } = normalizeImport(files, undefined, 'claude:suite');
  assert.equal(model.name, 'suite');
  assert.deepEqual(model.skills.map(item => item.name), ['first']);
  assert.equal(subset.has('skills/other/SKILL.md'), false);
  const small = normalizeImport(files, undefined, 'claude:small');
  assert.equal(small.model.version, '1.2.3');
  assert.equal(small.model.skills[0].invocation, 'user');
  assert.throws(() => normalizeImport(new Map([...files, ['.claude-plugin/plugin.json', Buffer.from('{"name":"suite"}')]]),
    undefined, 'claude:suite'), invalid);
  const entry = { name: 'duplicate', source: './' };
  assert.throws(() => listEntries(tree({ 'marketplace.json': { plugins: [entry, entry] } }), ''), invalid);
});

test('Codex plugin and explicit skill selections are independent of companion apps and hooks', () => {
  const files = tree({
    '.agents/plugins/marketplace.json': { name: 'test', plugins: [{ name: 'hello', source: { source: 'local', path: './tool' } }] },
    'tool/.codex-plugin/plugin.json': { name: 'hello', skills: './skills/first/', mcpServers: './.mcp.json', apps: './.app.json' },
    'tool/.mcp.json': { mcpServers: { docs: { type: 'http', url: 'https://docs.invalid/' } } },
    'tool/.app.json': {}, 'tool/hooks.json': {}, 'tool/skills/first/SKILL.md': skill('first'),
    'tool/skills/second/SKILL.md': skill('second'), 'tool/commands/unintended.md': 'Unselected',
  });
  const result = normalizeImport(files, undefined, 'codex:hello');
  assert.equal(result.ecosystem, 'codex-marketplace');
  assert.equal(result.converted, true);
  assert.deepEqual(result.model.skills.map(s => s.name), ['first']);
  assert.equal(result.model.tool_servers[0].name, 'docs');
  assert.ok(result.diagnostics.length >= 2);
  const standalone = normalizeImport(files, undefined, 'skill:tool/skills/second');
  assert.equal(standalone.model.name, 'second');
  assert.deepEqual([...standalone.files.keys()], ['SKILL.md']);
});

test('Registry pages preserve versioned choices, retirements and explicit vault bindings without installing dependencies', () => {
  const first = { name: 'org.example/server', version: '1.2', remotes: [{ type: 'streamable-http',
    url: 'https://example.invalid/mcp', headers: [{ name: 'Authorization', isSecret: true }] }] };
  const files = tree({ 'server.json': { servers: [{ server: first },
    { server: { ...first, version: '0.9' }, _meta: { 'io.modelcontextprotocol.registry/official': { status: 'deprecated' } } },
    { server: { name: 'org.example/cli', version: '1.0', packages: [{ registryType: 'npm', identifier: 'cli', version: '1.0' }] } },
  ] } });
  const all = listEntries(files, '');
  assert.equal(all.length, 3);
  assert.throws(() => normalizeImport(files), invalid);
  const pkg = normalizeImport(files, undefined, all[0].entry);
  assert.equal(pkg.ecosystem, 'mcp-registry');
  assert.equal(pkg.model.config_fields[0].sensitive, true);
  assert.equal(pkg.model.config_fields[0].default, null);
  assert.equal(pkg.model.version, '1.2');
  assert.throws(() => normalizeImport(files, undefined, all[1].entry), invalid);
  const cli = normalizeImport(files, undefined, all[2].entry);
  assert.equal(cli.model.execution, undefined);
  assert.ok(cli.diagnostics.some(note => note.includes('cli@1.0')));
  first.remotes[0].headers[0] = Object.assign(first.remotes[0].headers[0], { default: 'must-not-archive' });
  assert.throws(() => normalizeImport(tree({ 'server.json': first })), invalid);
});

test('OpenCode v2 and legacy MCP configuration map only enabled declarative servers', () => {
  const servers = {
    local: { type: 'local', command: ['node', './tool.js'] },
    remote: { type: 'remote', url: 'https://remote.invalid', headers: { 'X-API-Key': '{env:API_KEY}' } },
    off: { disabled: true, type: 'remote', url: 'https://disabled.invalid' },
    oauth: { oauth: true, type: 'remote', url: 'https://oauth.invalid' },
  };
  for (const mcp of [servers, { servers }]) {
    const result = normalizeImport(tree({
      'opencode.json': { mcp, plugin: ['untrusted-package'] }, 'tool.js': 'throw new Error()',
      '.opencode/plugin/untrusted.ts': 'throw new Error()',
    }));
    assert.equal(result.ecosystem, 'opencode');
    assert.equal(result.model.execution?.tools[0].entry, 'tool.js');
    assert.equal(result.model.config_fields[0].key, 'API_KEY');
    assert.deepEqual(result.model.tool_servers.map(s => s.name), ['local','remote']);
    assert.ok(result.diagnostics.some(note => note.includes('OpenCode')));
  }
});

test('conversion rejects cleartext credentials, unsafe paths, malformed or ambiguous companion data', () => {
  assert.throws(() => normalizeImport(tree({ 'package/dist/mcp-app.html': '<html></html>' })), /MCP Apps HTML/);
  for (const files of [
    { 'plugin.json': { $schema: pluginSchema, name: 'sample' }, '.env': 'private' },
    { '.codex-plugin/plugin.json': { name: 'test', mcpServers: './server.json' },
      'server.json': { mcpServers: { unsafe: { type: 'http', url: 'https://example.invalid', oauth: { client_secret: 'cleartext' } } } } },
    { 'opencode.json': { mcp: { api: { type: 'remote', url: 'https://example.invalid?token=x' } } } },
    { 'opencode.json': { mcp: {} }, '.CLAUDE-PLUGIN/Plugin.json': '{}' },
    { '.codex-plugin/plugin.json': { name: 'simple', skills: '../workspace' } },
    { 'server.json': { name: 'org.example/unsafe', version: '2', packages: [{ identifier: 'unsafe',
      environmentVariables: [{ name: 'opaque', isSecret: true, default: 'no-literals' }] }] } },
    { '.claude-plugin/plugin.json': { name: 'unsafe', mcpServers: ['./config/here.json'] },
      'config/here.json': { mcpServers: { oauth: { oauth: { secret: 'no-literals' } } } } },
  ]) assert.throws(() => normalizeImport(tree(files)), invalid);
});

test('private HTTPS catalog pins TLS and digest, rejects redirects, metadata, compression, extra requests and mismatches', async t => {
  const pem = execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
    '-addext','subjectAltName=DNS:localhost,IP:127.0.0.1','-keyout','-','-out','-'],
  { encoding: 'utf8', stdio: ['ignore','pipe','ignore'] });
  const cert = pem.slice(pem.indexOf('-----BEGIN CERTIFICATE-----'));
  const previous = getCACertificates();
  setDefaultCACertificates([...previous, cert]);
  const calls: string[] = [];
  const data = Buffer.from(skill('approved'));
  const server = createServer({ cert, key: pem.slice(0, pem.indexOf('-----BEGIN CERTIFICATE-----')) }, (req, res) => {
    calls.push(req.url!);
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers.authorization, undefined);
    if (req.url === '/redirect') res.writeHead(302, { location: '/other' });
    if (req.url === '/encoded') res.writeHead(200, { 'content-encoding': 'gzip' });
    if (req.url === '/huge') res.writeHead(200, { 'content-length': 67_108_865 });
    res.end(data);
  });
  t.after(() => { server.closeAllConnections(); server.close(); setDefaultCACertificates(previous); });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'https://127.0.0.1:' + address.port;
  const sha256 = digest(data);
  const source: Source = { id: 'private', title: 'Test', description: '', source: 'https', private: true, ecosystem: 'agent-skill',
    url: origin + '/skill', sha256, filename: 'SKILL.md', version: '1' };
  assert.deepEqual((await retrieve(source, sha256)).data, data);
  for (const address of ['169.254.169.254','100.100.100.200','168.63.129.16','::ffff:169.254.170.2','fd00:ec2::254','224.0.0.1']) {
    assert.equal(allowedAddress(address, true), false);
  }
  await assert.rejects(retrieve({ ...source, private: false }, sha256), { statusCode: 403 });
  await assert.rejects(retrieve({ ...source, url: origin + '/?token=x' }, sha256), { statusCode: 403 });
  await assert.rejects(retrieve({ ...source, url: 'http://127.0.0.1' }, sha256), { statusCode: 403 });
  await assert.rejects(retrieve(source, '0'.repeat(64)), { statusCode: 409 });
  for (const path of ['/redirect','/encoded']) await assert.rejects(retrieve({ ...source, url: origin + path }, sha256), { statusCode: 502 });
  await assert.rejects(retrieve({ ...source, url: origin + '/huge' }, sha256), { statusCode: 413 });
  await assert.rejects(retrieve({ ...source, sha256: '0'.repeat(64) }, '0'.repeat(64)), { statusCode: 409 });
  assert.deepEqual(calls, ['/skill','/redirect','/encoded','/huge','/skill']);
  const gate = Promise.withResolvers<void>();
  const inFlight = [bounded(() => gate.promise), bounded(() => gate.promise)];
  await assert.rejects(bounded(async () => {}), { statusCode: 429 });
  gate.resolve();
  await Promise.all(inFlight);
});
