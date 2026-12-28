// Optional, real upstream archives + disposable PostgreSQL. No remote
// service, model, process execution or external account is implied by import.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fixture } from '../domain/database.js';
import { client } from '../agents/platform-client.js';
import { budgetApp, budgetBundle, createCatalog, upstream } from './platform-marketplace-catalog.mjs';

test('review pinned public archives, load the original approved skill and revoke it', async t => {
  const { owner, member, app, db } = await fixture(t);
  const { choices, pinPlugins, SkillProvider } = await import('../../server/plugins/skills.js');
  const { request, enable } = client(app, owner);
  const { user } = await client(app, member).request('GET', 'auth/me');
  const archiveCache = 'work/platform-upstream';
  await mkdir(archiveCache, { recursive: true, mode: 0o700 });
  const run = await mkdtemp(join(archiveCache, 'catalog-'));
  t.after(() => rm(run, { recursive: true, force: true }));
  const file = await createCatalog(run, { mirror: true, archiveCache });
  process.env.FERAE_PLUGIN_CATALOG_FILE = file;
  const rows = (await request('GET', 'plugin-catalog')).items;
  assert.equal(rows.length, 7);
  function multipart(bytes, filename) {
    const boundary = randomUUID();
    const body = Buffer.concat([Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="' +
      filename + '"\r\nContent-Type: application/octet-stream\r\n\r\n'), bytes, Buffer.from('\r\n--' + boundary + '--\r\n')]);
    return (url, status) => request('POST', url, body, status, { 'content-type': 'multipart/form-data; boundary=' + boundary });
  }
  const appArchive = await budgetApp(archiveCache);
  const blocked = await multipart(appArchive, 'budget.tgz')('plugin-packages', 422);
  assert.match(blocked.error.message, /MCP Apps HTML/);
  assert.equal((await db.query('SELECT * FROM plugin_packages')).rowCount, 0);
  t.diagnostic('budget-allocator 2.2.0 unsupported HTML refused before storage');
  const converted = await budgetBundle(archiveCache);
  assert.ok(converted.equals(await budgetBundle()));
  const budget = await multipart(converted, 'budget-worker.zip')('plugin-packages', 201);
  assert.equal(budget.model.domain.frontend, 'ui/main.js');
  assert.equal(budget.model.execution, undefined);
  assert.deepEqual(budget.files.map(f => f.path), ['NOTICE.txt', 'UPSTREAM-LICENSE.txt', 'plugin.json', 'ui/main.js']);
  t.diagnostic('budget-allocator data-only Worker ' + budget.digest);
  const packages = new Map();
  for (const row of rows) {
    const url = 'plugin-catalog/' + row.id + '/preview';
    const pkg = await request('POST', url, { sha256: row.sha256 }, 201);
    const lock = await request('GET', 'plugin-packages/' + pkg.id + '/compatibility');
    const expected = upstream.find(item => item.id === row.id);
    assert.equal(lock.sources[0].sha256, expected?.sha256 ?? row.sha256);
    assert.equal(lock.sources[0].version, expected?.commit ?? row.version);
    packages.set(row.id, pkg);
    t.diagnostic([row.id, pkg.digest, pkg.compatibility.level, pkg.model.skills.length, pkg.model.tool_servers.length].join(' '));
  }
  assert.equal((await db.query('SELECT * FROM plugin_installations')).rowCount, 0);
  assert.equal(packages.get('docs').model.skills.length, 3);
  assert.deepEqual(packages.get('docs').model.tool_servers[0].url, { literal: 'https://learn.microsoft.com/api/mcp' });
  assert.equal(packages.get('fix-ci').model.skills[0].name, 'gh-fix-ci');
  assert.equal(packages.get('fix-ci').model.execution, undefined);
  assert.equal(packages.get('exa').model.skills.length, 2);
  assert.equal(packages.get('exa').model.tool_servers[0].name, 'exa');
  assert.equal(packages.get('report').model.execution.tools[0].runtime, 'python');
  for (const id of ['writing', 'csv']) assert.equal(packages.get(id).model.domain.frontend, 'ui/main.js');
  const brand = packages.get('brand');
  assert.equal(brand.compatibility.level, 'direct');
  const staged = await request('POST', 'plugins', { package_id: brand.id }, 201);
  const path = 'plugins/' + staged.id;
  const name = 'brand-guidelines';
  const enabled = await enable(path, { version: staged.version, skills: [name] });
  const pins = await pinPlugins(user, choices.parse([{ installation_id: staged.id, skills: [{ name, activate: true }] }]));
  const provider = new SkillProvider(user, randomUUID(), pins);
  const activate = () => provider.call('skill.load', { name: name + ':' + name }, true);
  assert.match((await activate()).text, /Anthropic Brand Styling/);
  await request('POST', path + '/disable', { version: enabled.version });
  await assert.rejects(activate(), { code: 'plugin_not_enabled' });
  for (const [item, entry, count] of [
    ['brand','claude:example-skills',12],
    ['docs','claude:microsoft-docs',3],
    ['exa','registry:ai.exa/exa@3.7.0',0],
  ]) {
    const bytes = await readFile(join(dirname(file), item + '.zip'));
    const post = multipart(bytes, 'upstream.zip');
    const row = (await post('plugin-catalog/inspect', 200)).items.find(row => row.entry === entry);
    assert.equal(row.sha256, upstream.find(source => source.id === item).sha256);
    const pkg = await post('plugin-catalog/import?entry=' + encodeURIComponent(entry) + '&sha256=' + row.sha256, 201);
    assert.equal(pkg.model.skills.length, count);
    if (item === 'brand') assert.ok(!pkg.files.some(file => file.path.startsWith('skills/docx/')));
    if (item === 'brand') {
      const names = ['algorithmic-art', 'brand-guidelines', 'canvas-design', 'doc-coauthoring', 'frontend-design',
        'internal-comms', 'mcp-builder', 'skill-creator', 'slack-gif-creator', 'theme-factory', 'web-artifacts-builder',
        'webapp-testing'];
      assert.deepEqual(pkg.model.skills.map(s => s.name), names);
      assert.deepEqual(pkg.compatibility.permissions, names.map(name => 'skill ' + name));
      assert.deepEqual(pkg.model.tool_servers, []);
      assert.equal(pkg.model.execution, undefined);
      assert.equal(pkg.compatibility.level, 'partial');
    }
    if (item === 'docs') {
      assert.deepEqual(pkg.model.skills.map(s => s.name), ['microsoft-code-reference', 'microsoft-docs', 'microsoft-skill-creator']);
      assert.deepEqual(pkg.model.tool_servers.map(s => s.name), ['microsoft-learn']);
      assert.deepEqual(pkg.model.tool_servers[0].url, { literal: 'https://learn.microsoft.com/api/mcp' });
      assert.equal(pkg.compatibility.level, 'partial');
    }
    if (item === 'exa') assert.deepEqual(pkg.model.tool_servers[0].url, { literal: 'https://mcp.exa.ai/mcp' });
    t.diagnostic([entry, pkg.digest, pkg.compatibility.level, count].join(' '));
  }
});
