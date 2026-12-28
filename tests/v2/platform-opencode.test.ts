import assert from 'node:assert/strict';
import test from 'node:test';
import { zipSync } from 'fflate';
import { bindingHeaders } from '../../server/plugins/binding-headers.js';
import { readImport } from '../../server/platform/marketplace/entries.js';
import { normalizeImport } from '../../server/platform/marketplace/normalize.js';
import { digest } from '../../server/research/text.js';

const remote = { type: 'remote', url: 'https://docs.invalid/mcp', oauth: false };
const source = 'opencode.jsonc';
const raw = (text: string) => new Map([[source, Buffer.from(text)]]);
const config = (mcp: object) => raw(JSON.stringify({ mcp }));
const invalid = { statusCode: 422, code: 'plugin_package_invalid' };
const canary = 'open-code-canary';
const manifest = '.claude-plugin/plugin.json';

test('OpenCode JSONC import is inert, discards project settings and only binds opted-in authentication placeholders', async () => {
  const input = Buffer.from(`{
    // ignored local notes
    "$schema": "https://opencode.ai/config.json",
    "references": {"sample": {"path": "~/private/project"}},
    "mcp": { "servers": {
      "docs": {"type":"remote", "url":"https://docs.invalid/mcp", "oauth":false,
        "headers":{"Authorization":"Bearer {env:PATH}", "X-Locale":"zh"},},
      /* optional */ "off":{"disabled":true,"type":"remote","url":"https://disabled.invalid"},
    }, },
  }`);
  const archive = Buffer.from(zipSync({
    'project/.opencode/opencode.jsonc': input,
    'project/.opencode/plugins/session.ts': Buffer.from('throw new Error("unsupported")'),
    'project/skills/unselected/SKILL.md': Buffer.from('not a skill'),
    'project/LICENSE.txt': Buffer.from('license'),
    'project/LICENSE.json': Buffer.from('ignored unrelated data'),
  }));
  const imported = normalizeImport(await readImport(archive, 'sample.zip'));
  assert.equal(imported.ecosystem, 'opencode');
  assert.deepEqual([...imported.files.keys()].sort(), [manifest, 'LICENSE.txt']);
  assert.ok(imported.model.description.includes(digest(input)));
  assert.equal(imported.model.skills.length, 0);
  assert.equal(imported.model.execution, undefined);
  assert.equal(imported.model.tool_servers.length, 1);
  const [server] = imported.model.tool_servers;
  assert.equal(server.transport, 'streamable-http');
  assert.deepEqual(server.headers.Authorization, { config: 'PATH', scheme: 'Bearer' });
  assert.equal(bindingHeaders(server).ok, false);
  assert.equal(bindingHeaders(server, 'Authorization').ok, true);
  assert.equal(imported.model.config_fields[0].sensitive, true);
  assert.equal(imported.model.config_fields[0].default, null);
  assert.ok(imported.diagnostics.some(note => note.includes('off') && note.includes('已禁用')));
  assert.doesNotMatch(imported.files.get(manifest)!.toString(), /ignored local notes|private|disabled\.invalid|unsupported/);
  for (const filename of ['opencode.json', source]) {
    const direct = normalizeImport(await readImport(input, filename));
    assert.deepEqual(direct.model.tool_servers, imported.model.tool_servers);
  }
});

test('OpenCode rejects duplicate or ambiguous declarations, excessive depth, size, entries and malformed JSONC', async () => {
  for (const input of [
    '{"mcp":{},"mcp":{}}', '{"mcp":{"svc":{"type":"local","t\\u0079pe":"remote"}}}',
    '{"mcp":{"servers":{"docs":{"headers":{"Authorization":"", "authorization":""}}}}}',
    '{"mcp":{"server":{"__proto__":{}}}}', '{"mcp":{"constructor":{}}}',
    '{"mcp":{"service":{"enabled":true,"disabled":false}}}', '{"mcp":{"service":{"disabled":"false"}}}',
    '{"mcp":{"direct":{"type":"remote"},"servers":{}}}', '{"mcp":{"servers":[]}}',
    '{"mcp":{"servers":{},"timeout":{"type":"local"}}}', '{"mcp":{},,}', '{"mcp": {}} /*',
    '{"mcp":1e999}', '{"mcp":{}}{}', '{"name":"\\u0000"}', '{"name":"\\uD800"}',
    '{"deep":' + '['.repeat(36) + ']'.repeat(36) + '}', '{"many":[' + '1,'.repeat(32769) + ']}',
  ]) assert.throws(() => normalizeImport(raw(input)), invalid);
  const dual = config({});
  dual.set('opencode.json', Buffer.from('{}'));
  assert.throws(() => normalizeImport(dual), invalid);
  const mixed = config({});
  mixed.set('.mcp.json', Buffer.from('{}'));
  assert.throws(() => normalizeImport(mixed), invalid);
  const secondary = config({});
  secondary.set(manifest, Buffer.from('{"name":"another"}'));
  assert.throws(() => normalizeImport(secondary), invalid);
  await assert.rejects(readImport(Buffer.alloc(1024 ** 2 + 1), source), { statusCode: 413 });
  await assert.rejects(readImport(Buffer.of(0xff), source), invalid);
  assert.throws(() => normalizeImport(config(Object.fromEntries(Array.from({ length: 129 }, (_, i) => ['s' + i, remote])))), invalid);
});

test('OpenCode never accepts hidden keys, literal credentials, secret-bearing comments or file substitutions', () => {
  const docs = { ...remote, disabled: true };
  const embedded = config({ service: { type: 'local', command: ['node', 'tool.js'] } });
  embedded.set('tool.js', Buffer.from('const api_key = "' + canary + '"'));
  for (const files of [
    embedded,
    raw('// token=' + canary + '\n{}'), raw('{ /* "api_key": "' + canary + '" */ }'),
    raw('{ /* \\u0061pi_key=' + canary + ' */ }'),
    raw('{"provider":{"item":{"apiKey":"' + canary + '"}}}'),
    raw('{"mcp":{}, "ignored":"{file:~/.private}"}'),
    config({ service: { ...docs, headers: { Authorization: 'Bearer ' + canary } } }),
    config({ service: { ...docs, oauth: { client_secret: canary } } }),
    config({ service: { ...docs, url: 'https://docs.invalid/?api_key=' + canary } }),
    config({ service: { type: 'local', enabled: false, command: ['node', 'tool.js', '--token', canary] } }),
    config({ service: { type: 'local', command: ['node', 'tool.js'], environment: { PASSWORD: canary } } }),
  ]) assert.throws(() => normalizeImport(files), (error: Error) => {
    assert.ok(!JSON.stringify(error).includes(canary) && !error.message.includes(canary));
    return 'code' in error && error.code === invalid.code;
  });
});

test('OpenCode skips whole endpoints when auth, addressing, execution or transport cannot be preserved', () => {
  const retained = { ...remote, headers: { 'x-api-key': '{env:DOCS_KEY}' } };
  const local = { type: 'local', command: ['node', './tool.js'] };
  const files = config({ servers: {
    ok: retained, script: local, auth: { ...remote, oauth: {} }, identity: { ...remote, identity: 'login' },
    dynamic: { ...remote, url: 'https://{env:HOST}/mcp' }, http: { ...remote, url: 'http://localhost' },
    fixed: { ...remote, protocol: 'legacy' }, headers: { ...remote, headers: { 'X-Org': '{env:ORG}' } },
    two: { ...remote, headers: { Authorization: 'Bearer {env:API}', 'x-api-key': '{env:KEY}' } },
    cwd: { ...local, cwd: './outside' }, env: { ...local, environment: { LANG: 'zh' } },
    variable: { ...local, command: ['node', './tool.js', '{env:PARAM}'] },
    host: { ...local, command: ['node', './host.ts'] }, npx: { ...local, command: ['npx', '-y', 'tool'] },
  } });
  files.set('tool.js', Buffer.from('throw new Error("never execute")'));
  files.set('host.ts', Buffer.from('throw new Error("never load")'));
  const result = normalizeImport(files);
  assert.deepEqual(result.model.tool_servers.map(t => t.name), ['ok', 'script']);
  assert.deepEqual(result.model.execution?.tools.map(t => t.entry), ['tool.js']);
  assert.deepEqual(result.model.config_fields.map(f => f.key), ['DOCS_KEY']);
  assert.deepEqual([...result.files.keys()].sort(), [manifest, 'tool.js']);
  assert.equal(result.diagnostics.length, 12);
  assert.ok(result.diagnostics.some(note => note.includes('OAuth')));
  assert.ok(result.diagnostics.some(note => note.includes('npx')));
});

test('legacy enabled-only stubs do not add authority, including a server literally named servers', () => {
  const data = normalizeImport(config({ servers: remote, off: { ...remote, enabled: false }, missing: { enabled: true } }));
  assert.deepEqual(data.model.tool_servers.map(t => t.name), ['servers']);
  assert.ok(data.diagnostics.some(note => note.includes('off')));
  assert.ok(data.diagnostics.some(note => note.includes('missing')));
});
