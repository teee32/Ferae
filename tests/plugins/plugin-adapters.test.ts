import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inspectPackage, pluginSchema } from '../../server/plugins/adapters.js';
import { normalizeSkill } from '../../server/plugins/skill-text.js';

const tree = (files: Record<string, unknown>) => new Map(Object.entries(files)
  .map(([path, text]) => [path, Buffer.from(typeof text === 'string' ? text : JSON.stringify(text))] as const));
const invalid = { statusCode: 422, code: 'plugin_package_invalid' };
const guide = '---\nname: guide\ndescription: Review methods\n---\nRead primary sources.';

// Unmodified manifest pair from exa-labs/exa-mcp-server@15ffb50519e719dc791cdc750ce5ed1934c0a1ed.
// The upstream MIT license accompanies these fixtures. No requests are made to the server.
test('Agent Plugins schema, manifest precedence and normalization are independent of archive order', () => {
  const files = tree({
    '.claude-plugin/plugin.json': { name: 'legacy' },
    'gemini-extension.json': {}, 'SKILL.md': guide,
    'skills/guide/SKILL.md': guide, 'skills/other/SKILL.md': guide.replace('name: guide', 'name: mismatched'),
  });
  for (const name of ['plugin.json','mcp.json']) files.set(name, readFileSync(new URL('../fixtures/plugin-exa/' + name, import.meta.url)));
  const model = inspectPackage(files);
  assert.deepEqual(inspectPackage(new Map([...files].reverse())), model);
  assert.equal(model.format, 'agent-plugin');
  assert.equal(model.name, 'exa');
  assert.equal(model.spec_version, '1.0.0');
  assert.deepEqual(model.tool_servers, [{
    name: 'exa', transport: 'streamable-http', url: { literal: 'https://mcp.exa.ai/mcp?client=agent-plugin' },
    headers: { 'x-exa-source': { literal: 'agent-plugin' } },
  }]);
  assert.equal(model.diagnostics.filter(d => d.code === 'manifest_ignored').length, 3);
  assert.deepEqual(model.skills.map(s => s.name), ['guide']);
  assert.ok(model.unsupported.some(item => item.path === 'skills/other/SKILL.md' && item.reason === 'invalid_skill'));
  assert.equal(inspectPackage(files, 'claude-plugin').name, 'legacy');
  assert.equal(inspectPackage(files, 'agent-skill').name, 'guide');
});

test('Claude hooks and shell substitutions stay inert, with no authority derived from allowed-tools', () => {
  const model = inspectPackage(tree({
    '.claude-plugin/plugin.json': {
      name: 'reading', skills: ['./extras'], commands: ['./actions'], hooks: './hooks/hooks.json',
      network: { hosts: ['example.com'] }, dependencies: ['private'], defaultEnabled: true,
    },
    'hooks/hooks.json': { command: 'exit 42' }, 'workflows/entry.js': 'throw new Error()',
    'skills/guide/SKILL.md': [
      '---', 'allowed-tools: Bash(*)', 'hooks: { command: nope }', 'description: Review', 'when_to_use: Summaries',
      'license: MIT', 'metadata: { owner: reader }', '---', 'Use a sub-agent.',
      '!\x60exit 42\x60 and !\x60echo dangerous\x60', '\x60\x60\x60!', 'dangerous', '\x60\x60\x60', 'Done.',
    ].join('\r\n'),
    'skills/guide/scripts/start.js': 'throw new Error()',
    'skills/deep/hidden/SKILL.md': guide,
    'extras/append/SKILL.md': 'Another instruction',
    'commands/obsolete.md': 'Do not load', 'actions/db/migrate.md': 'Manual only',
    'agents/ignored.md': 'Subagent',
  }));
  assert.equal(model.format, 'claude-plugin');
  assert.deepEqual(model.requested_hosts, ['example.com']);
  assert.deepEqual(model.tool_servers, []);
  assert.deepEqual(model.skills.map(s => s.name), ['db:migrate', 'append', 'guide']);
  assert.equal(model.skills[0].invocation, 'user');
  const skill = model.skills[2];
  assert.equal(skill.shell_injections, 3);
  assert.equal(skill.body.split('[shell command execution disabled by policy]').length, 4);
  assert.ok(!/exit 42|dangerous/u.test(skill.body));
  assert.ok(skill.body.endsWith('Done.'));
  assert.deepEqual(skill.ignored_frontmatter, ['allowed-tools', 'hooks']);
  assert.ok(skill.has_scripts && skill.expects_shell && skill.expects_subagents);
  assert.equal(skill.description, 'Review\nSummaries');
  assert.deepEqual(skill.metadata, { owner: 'reader' });
  for (const reason of ['hooks_not_supported', 'host_code_not_supported', 'requires_runner', 'agents_not_supported',
    'skill_outside_scan_path', 'dependency_missing', 'command_not_selected']) {
    assert.ok(model.unsupported.some(issue => issue.reason === reason), reason);
  }
});

test('standalone skills expand user parameters and virtual paths exactly once', () => {
  const content = guide.replace('---\nRead', 'arguments: [topic, other]\ndisable-model-invocation: true\n---\nRead');
  const model = inspectPackage(tree({ 'SKILL.md': content }));
  assert.equal(model.format, 'agent-skill');
  assert.equal(model.name, 'guide');
  assert.equal(model.skills[0].invocation, 'user');
  const text = '$ARGUMENTS|$ARGUMENTS[1]|$0|$topic|${CLAUDE_SESSION_ID}|${CLAUDE_EFFORT}|${CLAUDE_PROJECT_DIR}|${PLUGIN_ROOT}|${CLAUDE_SKILL_DIR}|${CLAUDE_PLUGIN_DATA}';
  assert.equal(normalizeSkill(text, ['$1', 'review'], model.skills[0].arguments, 'task-1', 'skills/guide'),
    '$1 review|review|$1|$1|task-1|${CLAUDE_EFFORT}|/work|/plugin|/plugin/skills/guide|/plugin-data');
  assert.equal(inspectPackage(tree({ 'skills/model/SKILL.md': '---\nuser-invocable: false\n---\nModel only' })).skills[0].invocation, 'model');
});

test('hardened manifests refuse ambiguous YAML, bad component paths, oversized text and unsafe values', () => {
  for (const entry of ['disable-model-invocation: text', 'name: &anchor guide', 'name: *alias', 'name: !local guide', 'name: !!str guide',
    'name: one\nname: two', 'name: "\\u0000"', '__proto__: unsafe', 'name: ' + '['.repeat(40) + ']'.repeat(40)]) {
    assert.throws(() => inspectPackage(tree({ 'skills/demo/SKILL.md': '---\n' + entry + '\n---\nBody' })), invalid);
  }
  for (const path of ['../x', '/tmp/x', './data/../x', './x\\y', 'extras', '././other']) {
    assert.throws(() => inspectPackage(tree({ '.claude-plugin/plugin.json': { name: 'demo', skills: [path] } })), invalid);
  }
  for (const manifest of [
    { name: 'demo' }, { $schema: pluginSchema, name: 'Invalid' },
    { $schema: pluginSchema, name: 'valid', hooks: [] },
    '{"name":"demo","x":' + '['.repeat(40) + ']'.repeat(40) + '}',
  ]) assert.throws(() => inspectPackage(tree({ 'plugin.json': manifest })), invalid);
  assert.throws(() => inspectPackage(tree({ 'SKILL.md': 'x'.repeat(1048577) })), invalid);
  assert.throws(() => inspectPackage(new Map([['SKILL.md', Buffer.from([0xff])]])), invalid);
  assert.throws(() => inspectPackage(tree({ 'SKILL.md': 'missing frontmatter' })), invalid);
  assert.throws(() => inspectPackage(tree({ 'SKILL.md': guide + '!\x60a\x60'.repeat(1025) })), { statusCode: 413 });
});

test('Claude MCP components merge deterministically and request bindings without reading host variables', () => {
  const model = inspectPackage(tree({
    '.claude-plugin/plugin.json': { name: 'demo', mcpServers: ['./more.json', './bundle.mcpb'] },
    '.mcp.json': {
      legacy: { type: 'sse', url: 'https://ignored.invalid' },
      helper: { type: 'http', url: 'https://ignored.invalid', headersHelper: 'ignored' },
      local: { command: 'node', args: ['./main.js'] },
      invalid: { url: 'https://ignored.invalid' },
      github: { type: 'http', url: 'https://superseded.invalid' },
    },
    'more.json': { mcpServers: { github: {
      type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: 'Bearer ${GITHUB_PERSONAL_ACCESS_TOKEN}' },
    } } },
  }));
  assert.deepEqual(model.tool_servers.map(s => s.transport), ['streamable-http', 'stdio']);
  assert.deepEqual(model.tool_servers[0], {
    name: 'github', transport: 'streamable-http', url: { literal: 'https://api.githubcopilot.com/mcp/' },
    headers: { Authorization: { config: 'GITHUB_PERSONAL_ACCESS_TOKEN', scheme: 'Bearer' } },
  });
  assert.ok(model.config_fields[0].sensitive && model.config_fields[0].required);
  assert.equal(model.config_fields[0].default, null);
  for (const reason of ['transport_not_supported','bundle_not_supported','headers_helper_not_supported','requires_runner']) {
    assert.ok(model.unsupported.some(item => item.reason === reason), reason);
  }
});

test('Claude rejects stored defaults for explicit, named and inferred secrets regardless of binding order', () => {
  const inspect = (userConfig: object, headers: Record<string, string> = {}) => inspectPackage(tree({
    '.claude-plugin/plugin.json': {
      name: 'demo', userConfig,
      mcpServers: { search: { type: 'http', url: 'https://example.invalid/mcp', headers } },
    },
  }));
  assert.throws(() => inspect({ CUSTOM: { sensitive: true, default: 'demo-canary' } }), invalid);
  assert.throws(() => inspect({ PASSWORD: { default: 'demo-canary' } }), invalid);
  const auth = { Authorization: 'Bearer ${user_config.CUSTOM}' };
  assert.throws(() => inspect({ CUSTOM: { default: 'demo-canary' } }, auth), invalid);
  const fallback = { 'X-Source': '${CUSTOM:-demo-canary}' };
  for (const headers of [{ ...fallback, ...auth }, { ...auth, ...fallback }]) {
    assert.throws(() => inspect({ CUSTOM: {} }, headers), invalid);
  }
  const model = inspect({ CUSTOM: { default: '' }, REGION: { default: 'public' } }, auth);
  assert.equal(model.config_fields.find(field => field.key === 'CUSTOM')?.default, null);
  assert.equal(model.config_fields.find(field => field.key === 'REGION')?.default, 'public');
});

test('credentials never become literal headers or URL parameters', () => {
  const url = 'https://example.com/mcp';
  for (const config of [
    { url, headers: { Authorization: 'Bearer hardcoded' } },
    { url, headers: { 'X-Api-Key': '${ACCESS_TOKEN:-unsafe}' } },
    { url, headers: { Host: 'untrusted' } },
    { url, headers: { 'X-Name': 'test\r\nHost: forged' } },
    { url: 'https://user:pass@example.com/' },
    { url: url + '?apiKey=test' },
    { url: url + '?key=test' },
    { url: url + '?%61uth=test' },
    { url: url + '?sig=test' },
    { url, headers: { 'X-Auth': 'test' } },
    { url: '${PERSONAL_ACCESS_TOKEN}' },
  ]) assert.throws(() => inspectPackage(tree({ '.mcp.json': { key: { type: 'http', ...config } } })), invalid);
});
