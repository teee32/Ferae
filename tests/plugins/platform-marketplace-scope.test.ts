import assert from 'node:assert/strict';
import test from 'node:test';
import { zipSync } from 'fflate';
import { connectPluginAdmin } from '../../domain-sdk/plugin-admin.js';
import { compatibility } from '../../server/platform/marketplace/compatibility.js';
import { agent11 } from '../../server/platform/marketplace/convert.js';
import { normalizeImport, type Normalized } from '../../server/platform/marketplace/normalize.js';
import { digest } from '../../server/research/text.js';
import { fixture } from '../domain/database.js';

const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const skill = Buffer.from('---\nname: selected\ndescription: Summarize the page\n---\nRead it carefully.');
const service = { type: 'http', url: 'https://docs.invalid/mcp' };
const command = Buffer.from('Review the current page.');
const root = '.claude-plugin/marketplace.json';
const choose = (files: Map<string, Buffer>, name: string) => normalizeImport(files, undefined, 'claude:' + name);
function review(item: Normalized) {
  const { model } = item;
  const files = [...item.files].map(([path, data]) => ({ path, size: data.length, sha256: digest(data) }));
  return compatibility({ model, name: model.name, format: model.format, files, id: 'test',
    digest: digest(json(files)), bytes: files.reduce((sum, f) => sum + f.size, 0) }, item);
}

function marketplace(plugins: object[], dir = '') {
  return new Map([
    [root, json({ metadata: { pluginRoot: './plugins' }, plugins })],
    [dir + 'skills/selected/SKILL.md', skill],
    [dir + 'commands/review.md', command],
    [dir + '.mcp.json', json({ mcpServers: { docs: service } })],
  ]);
}

test('shared Claude marketplace selections keep separate commands, skills and MCP grants', () => {
  const files = marketplace([
    { name: 'writer', source: './', strict: false, skills: ['./skills/selected'] },
    { name: 'reviewer', source: '.', commands: './commands/review.md' },
    { name: 'external', source: './', mcpServers: { search: service } },
    { name: 'both', source: './', skills: './skills/selected', mcpServers: ['./.mcp.json', { search: service }] },
  ]);
  const writer = choose(files, 'writer');
  assert.deepEqual(review(writer).permissions, ['skill selected']);
  assert.equal(writer.files.has('commands/review.md'), false);
  assert.equal(writer.files.has('.mcp.json'), false);
  assert.ok(writer.diagnostics.some(note => note.includes('共享目录')));
  const reviewer = choose(files, 'reviewer');
  assert.deepEqual(review(reviewer).permissions, ['skill review']);
  assert.equal(reviewer.model.skills[0].invocation, 'user');
  assert.equal(reviewer.files.has('skills/selected/SKILL.md'), false);
  const remote = choose(files, 'external');
  assert.deepEqual(remote.model.skills, []);
  assert.deepEqual(remote.model.tool_servers.map(s => s.name), ['search']);
  const both = choose(files, 'both');
  assert.deepEqual(both.model.skills.map(s => s.name), ['selected']);
  assert.deepEqual(both.model.tool_servers.map(s => s.name), ['docs', 'search']);
  assert.deepEqual(choose(files, 'writer'), writer);
  files.set('.mcp.json', json({ mcpServers: { docs: { ...service, headers: { Authorization: 'synthetic-only' } } } }));
  assert.throws(() => choose(files, 'writer'), { code: 'plugin_package_invalid' });
});

test('shared paths honor pluginRoot aliases and do not infer stdio execution from a sibling', () => {
  const files = marketplace([
    { name: 'writer', source: 'suite', skills: ['./skills/selected'] },
    { name: 'runtime', source: './plugins/suite/', mcpServers: './.mcp.json' },
  ], 'plugins/suite/');
  files.set('plugins/suite/.mcp.json', json({ mcpServers: { stats: { command: 'node', args: ['./stats.js'] } } }));
  files.set('plugins/suite/stats.js', Buffer.from('throw new Error("never run")'));
  const writer = choose(files, 'writer');
  assert.equal(writer.model.execution, undefined);
  assert.deepEqual(review(writer).permissions, ['skill selected']);
  const runtime = choose(files, 'runtime');
  assert.deepEqual(runtime.model.execution?.tools.map(tool => tool.entry), ['stats.js']);
  assert.deepEqual(runtime.model.skills, []);
});

test('a skill with an explicit nonstandard location does not become a default command', () => {
  const files = marketplace([
    { name: 'writer', source: './', skills: './commands/selected' },
    { name: 'reviewer', source: './', commands: './commands/review.md' },
  ]);
  files.set('commands/selected/SKILL.md', skill);
  const writer = choose(files, 'writer');
  assert.deepEqual(writer.model.skills.map(s => [s.name, s.invocation]), [['selected', 'both']]);
  assert.deepEqual(review(writer).permissions, ['skill selected']);
});

test('standalone Claude plugins, unique directories and explicit manifests keep normal discovery', () => {
  const files = marketplace([
    { name: 'suite', source: './', skills: './skills/selected' },
    { name: 'unrelated', source: './other' },
  ]);
  files.set('other/commands/notes.md', command);
  function defaults(item: Normalized) {
    assert.deepEqual(item.model.skills.map(s => s.name), ['review', 'selected']);
    assert.deepEqual(item.model.tool_servers.map(s => s.name), ['docs']);
    assert.deepEqual(item.diagnostics, []);
  }
  defaults(choose(files, 'suite'));
  files.set(root, json({ plugins: [{ name: 'suite', source: './' }, { name: 'alias', source: './' }] }));
  defaults(choose(files, 'suite'));
  files.set('.claude-plugin/plugin.json', json({ name: 'suite', skills: './skills/selected' }));
  defaults(choose(files, 'suite'));
  files.delete(root);
  defaults(normalizeImport(files));
});

test('Agent Plugins 1.1 reports ignored namespaces without interpreting their contents or hiding supported components', () => {
  // Adapted example from Agent Plugins 1.1 section 8.1, CC BY 4.0. Changed skill and action.
  // https://github.com/agentplugins/agent-plugins-spec/blob/3d00b03add3144cf21697ece5b233cb2af41d886/spec/1.1.0.md#81-extension-data
  const plugin = (extensions: object) => new Map([
    ['plugin.json', json({ $schema: agent11, name: 'summarize', extensions })],
    ['skills/selected/SKILL.md', skill],
  ]);
  const files = plugin({ 'com.example.editor': { selectionActions: [{ label: 'Review', skill: 'selected' }] } });
  const item = normalizeImport(files);
  assert.deepEqual(item.files, files);
  assert.equal(review(item).level, 'partial');
  assert.deepEqual(review(item).permissions, ['skill selected']);
  assert.ok(item.diagnostics.some(note => note.includes('com.example.editor') && !note.includes('Review')));
  assert.equal(review(normalizeImport(plugin({}))).level, 'converted');
  const domain = { schema_version: 1, api_versions: [1], inputs: ['text/csv'], outputs: ['image/svg+xml'],
    tools: [], capabilities: [] };
  const supported = review(normalizeImport(plugin({ 'ferae-domain': domain })));
  assert.equal(supported.level, 'converted');
  assert.deepEqual(supported.permissions, ['domain', 'skill selected']);
  const execution = { schema_version: 1, tools: [{ name: 'count', runtime: 'cli', entry: 'wc' }] };
  assert.equal(review(normalizeImport(plugin({ 'ferae-execution': execution }))).level, 'environment');
  const current = normalizeImport(plugin({ 'ferae-domain': domain, 'ferae-execution': execution }));
  for (const extensions of [
    { 'vibe-domain': domain, 'vibe-execution': execution },
    { 'vibe-domain': domain, 'ferae-execution': execution },
    { 'ferae-domain': domain, 'vibe-execution': execution },
  ]) {
    const previous = normalizeImport(plugin(extensions));
    assert.deepEqual(previous.files, plugin(extensions));
    assert.deepEqual(previous.model, current.model);
    assert.deepEqual(previous.diagnostics, current.diagnostics);
    // The same tool is available, but its binding must still include the
    // changing manifest bytes. Existing execution grants cannot transfer.
    const grants = review(previous).permissions;
    assert.deepEqual(grants, ['domain', grants[1], 'skill selected']);
    assert.match(grants[1], /^execute count cli wc [0-9a-f]{64}$/u);
    assert.notEqual(grants[1], review(current).permissions[1]);
  }
  for (const ambiguous of [
    { 'vibe-domain': domain, 'ferae-domain': domain },
    { 'ferae-execution': execution, 'vibe-execution': execution },
  ]) assert.throws(() => normalizeImport(plugin(ambiguous)), { code: 'plugin_package_invalid', statusCode: 422 });
  const mixed = normalizeImport(plugin({ 'ferae-execution': execution, 'org.example.other': { tools: 'opaque' } }));
  assert.equal(review(mixed).level, 'partial');
  assert.deepEqual(mixed.model.execution?.tools.map(t => t.name), ['count']);
  assert.throws(() => normalizeImport(plugin({ 'org.example.other': 'invalid' })), { code: 'plugin_package_invalid' });
});

test('Agent Plugins reports only nonempty MCP extension sets while retaining the remote', () => {
  for (const extensions of [{}, { 'org.example.client': { feature: 'opaque' } }]) {
    const item = normalizeImport(new Map([
      ['plugin.json', json({ $schema: agent11, name: 'portable' })],
      ['mcp.json', json({ $schema: agent11.replace('plugin.', 'mcp.'), mcpServers: {
        docs: { type: 'streamable-http', url: service.url, extensions },
      } })],
    ]));
    assert.equal(review(item).level, Object.keys(extensions).length ? 'partial' : 'configuration');
    assert.deepEqual(item.model.tool_servers.map(s => s.name), ['docs']);
  }
});

test('Ferae refuses sibling grants and repeats the exact selection without replacing an installation', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const files = marketplace([
    { name: 'writer', source: './', skills: ['./skills/selected'] },
    { name: 'reviewer', source: './', commands: './commands/review.md', mcpServers: './.mcp.json' },
  ]);
  const archive = new File([Buffer.from(zipSync(Object.fromEntries(files)))], 'suite.zip');
  const { app, owner, db } = await fixture(t);
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const admin = connectPluginAdmin({ api, headers: owner });
  const { items } = await admin.inspect(archive);
  const writer = items.find(row => row.entry === 'claude:writer');
  const reviewer = items.find(row => row.entry === 'claude:reviewer');
  assert.ok(writer && reviewer);
  const selected = await admin.importEntry(archive, writer);
  assert.deepEqual(selected.compatibility.permissions, ['skill selected']);
  const draft = await admin.stage(selected.id);
  const version = draft.version;
  await assert.rejects(admin.grant(draft.id, { version, skills: ['review'] }), { status: 422 });
  await assert.rejects(admin.grant(draft.id, { version, skills: [], servers: {
    docs: { enabled: true, tools: [] },
  } }), { status: 422 });
  const granted = await admin.grant(draft.id, { version, skills: ['selected'] });
  assert.ok(granted.catalog_digest);
  const enabled = await admin.enable(draft.id, granted.version, granted.catalog_digest);
  const other = await admin.importEntry(archive, reviewer);
  assert.notEqual(other.id, selected.id);
  assert.deepEqual(other.model.skills?.map(s => s.name), ['review']);
  assert.deepEqual(other.model.tool_servers?.map(s => s.name), ['docs']);
  const repeated = await admin.importEntry(archive, writer);
  assert.equal(repeated.id, selected.id);
  assert.deepEqual(repeated.compatibility.added, []);
  assert.equal((await admin.stage(repeated.id)).id, draft.id);
  assert.equal((await admin.show(draft.id)).version, enabled.version);
  assert.equal((await db.query('SELECT * FROM plugin_package_sources')).rowCount, 2);
  assert.equal((await db.query('SELECT * FROM plugin_installations')).rowCount, 1);

  await t.test('review an older 1.1.0 package without rewriting historical diagnostics or its source lock', async () => {
    const bytes = zipSync({
      'plugin.json': json({ $schema: agent11, name: 'portable', extensions: { 'org.example.editor': {} } }),
      'skills/selected/SKILL.md': skill,
    });
    const file = new File([Buffer.from(bytes)], 'portable.zip');
    const pkg = await admin.upload(file);
    const [note] = pkg.compatibility.diagnostics;
    assert.match(note, /org\.example\.editor/);
    const history = async () => (await db.query('SELECT * FROM plugin_package_sources WHERE package_id=$1', [pkg.id])).rows;
    assert.deepEqual((await admin.review(pkg.id)).compatibility, pkg.compatibility);
    for (const legacy of [[], ['prior diagnostic']]) {
      // Recreate the diagnostics as they were recorded before extension reporting.
      await db.query('UPDATE plugin_package_sources SET diagnostics=$2 WHERE package_id=$1', [pkg.id, JSON.stringify(legacy)]);
      const before = await history();
      const current = await admin.review(pkg.id);
      assert.deepEqual(current.compatibility, { ...pkg.compatibility, diagnostics: [note, ...legacy] });
      assert.deepEqual(current.sources[0].diagnostics, legacy);
      assert.equal((await admin.upload(file)).id, pkg.id);
      assert.deepEqual(await admin.review(pkg.id), current);
      assert.deepEqual(await history(), before);
    }
  });
});
