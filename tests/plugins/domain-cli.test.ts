import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unpackPlugin } from '../../server/plugins/archive.js';
import { inspectPackage } from '../../server/plugins/adapters.js';
import { fixture } from '../domain/database.js';
import { client } from '../agents/platform-client.js';

const cli = (...args: string[]) => promisify(execFile)(process.execPath,
  ['--import', 'tsx', 'domain-sdk/cli.ts', ...args], { env: { ...process.env, NODE_ENV: 'test' } });

test('empty directory → public CLI → custom tool → reviewed ZIP without host code', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'domain-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cli('init', dir, '--name', 'custom-notes');
  await assert.rejects(cli('init', dir), /Expected empty directory/);
  const path = join(dir, 'plugin.json');
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(manifest.extensions['ferae-domain'].frontend, 'ui/index.html');
  manifest.extensions['ferae-domain'].tools.push({ name: 'headings', required: true });
  await writeFile(path, JSON.stringify(manifest));
  const module = join(dir, 'tools.mjs');
  await writeFile(module, `export default (registry, defineTool) =>
    registry.register(defineTool('headings', 'Count headings', async (_, input) =>
      ({ media: 'application/json', text: JSON.stringify({ count: input.text.split('\\n').filter(s => s.startsWith('# ')).length }) })))`);
  await assert.rejects(cli('check', dir), /tools\[1\].*headings/);
  const { stdout } = await cli('smoke', dir, '--tools', module, '--tool', 'headings');
  assert.match(stdout, /"status":"succeeded"/);
  assert.match(stdout, /"count":1/);
  manifest.extensions['ferae-domain'].tools.unshift({ name: 'optional_tool', required: false });
  await writeFile(path, JSON.stringify(manifest));
  const fallback = await cli('smoke', dir, '--tools', module);
  assert.match(fallback.stderr, /Missing optional dependency.*optional_tool/);
  assert.match(fallback.stdout, /"tool":"text_stats".*"status":"succeeded"/);
  const zip = join(dir, 'bundle.zip');
  await cli('pack', dir, '--out', zip);
  const files = await unpackPlugin(await readFile(zip), 'bundle.zip');
  assert.equal(files.has('tools.mjs'), false);
  assert.equal(inspectPackage(files).name, 'custom-notes');
});

test('init --reading creates a packable Worker without HTML, host tools or sample data', async t => {
  const root = await mkdtemp(join(tmpdir(), 'domain-reading-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'lab-notes');
  await cli('init', dir, '--reading');
  await cli('check', dir);
  const zip = join(root, 'lab-notes.zip');
  await cli('pack', dir, '--out', zip);
  const files = await unpackPlugin(await readFile(zip), 'lab-notes.zip');
  assert.deepEqual([...files.keys()].sort(), ['plugin.json', 'ui/main.js']);
  const model = inspectPackage(files);
  assert.equal(model.name, 'lab-notes');
  assert.equal(model.domain?.frontend, 'ui/main.js');
  assert.deepEqual(model.domain?.tools, []);
  assert.deepEqual(model.domain?.capabilities, []);
  assert.deepEqual(files.get('ui/main.js'), await readFile('domain-sdk/examples/isolated-writing/ui/main.js'));
  await assert.rejects(cli('check', dir, '--reading'), /--reading is only for init/);
});

test('init validates the Ferae name and leaves existing files and linked directories alone', async t => {
  const root = await mkdtemp(join(tmpdir(), 'domain-init-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'My Notes');
  await assert.rejects(cli('init', dir, '--reading'), /Invalid --name/);
  await assert.rejects(cli('init', dir, '--reading', '--name', 'my--notes'), /Invalid --name/);
  assert.deepEqual(await readdir(root), []);
  const empty = await mkdtemp(join(root, 'empty-'));
  const link = join(root, 'link');
  await symlink(empty, link, 'junction');
  await assert.rejects(cli('init', link, '--reading'), /Expected empty directory/);
  assert.deepEqual(await readdir(empty), []);
  await cli('init', dir, '--reading', '--name', 'my-notes');
  const path = join(dir, 'ui/main.js');
  await writeFile(path, '// retained local edits');
  await assert.rejects(cli('init', dir, '--reading', '--name', 'replacement'), /Expected empty directory/);
  assert.equal(await readFile(path, 'utf8'), '// retained local edits');
  assert.equal(JSON.parse(await readFile(join(dir, 'plugin.json'), 'utf8')).name, 'my-notes');
});

test('Ferae accepts the generated ZIP and serves the approved Worker in a project', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'domain-grant-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cli('init', dir, '--name', 'reviewed-notes', '--reading');
  const zip = join(dir, 'bundle.zip');
  await cli('pack', dir, '--out', zip);
  const source = await readFile(join(dir, 'ui/main.js'), 'utf8');
  const sha256 = createHash('sha256').update(source).digest('hex');
  const { app, owner } = await fixture(t);
  const { request, stage, enable } = client(app, owner);
  const { id } = await request('POST', 'projects', { title: 'Ferae starter', visibility: 'private' }, 201);
  const { staged, path } = await stage(await readFile(zip));
  await enable(path, { version: staged.version, skills: [], domain: true, frontend: { sha256, tools: [] } });
  const ui = await request('GET', 'projects/' + id + '/' + path + '/frontend');
  assert.equal(ui.slug, 'reviewed-notes');
  assert.equal(ui.sha256, sha256);
  assert.equal(ui.source, source);
  assert.deepEqual(ui.tools, []);
});
