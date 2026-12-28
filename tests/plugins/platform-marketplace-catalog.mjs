// Prepare a private admin directory. --mirror downloads only these explicit,
// checksum-pinned public archives. Neither variant executes any plugin code.
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import memoryPins from '../fixtures/plugin-memory/artifacts.json' with { type: 'json' };
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { zipSync } from 'fflate';

const sha = data => createHash('sha256').update(data).digest('hex');
export const upstream = [
  { id: 'brand', title: 'Anthropic Brand Guidelines', repo: 'anthropics/skills', ecosystem: 'agent-skill',
    entry: 'skill:skills/brand-guidelines', commit: '719bc4d770751e89b8937629f83a2f87bcdef070',
    sha256: 'c1e62c21caa10bc8fdc78b136cb9af9eb08aadc6451955f3cdc2b646fb905cd0' },
  { id: 'docs', title: 'Microsoft Docs', repo: 'microsoftdocs/mcp', ecosystem: 'codex-marketplace',
    entry: 'codex:microsoft-docs', commit: '866ce7dc865ce2097309b0e400c8b83502674d5f',
    sha256: '78fa23d8fa0f8ef4615fd6cea8a7ae064ef0febbe1ad721faa88ff9f295c3c31' },
  { id: 'fix-ci', title: 'OpenAI gh-fix-ci', repo: 'openai/skills', ecosystem: 'agent-skill',
    entry: 'skill:skills/.curated/gh-fix-ci', commit: '49f948faa9258a0c61caceaf225e179651397431',
    sha256: '0bdf4c58d334509076ff62d92dbe38fc5e44bcdc1d21b27cc500cccc9ec3bfe0' },
  { id: 'exa', title: 'Exa MCP', repo: 'exa-labs/exa-mcp-server', ecosystem: 'agent-plugin',
    commit: '54f2e2d196b21b4cfc6d6464aed220cdb7b16752',
    sha256: '184e0bd1d899e786d311bb0e54cfa16b72584216e2d6fae99b5ca8ad3ace376e' },
];

async function download(url) {
  const { stdout } = await promisify(execFile)('curl', ['--disable', '--proto', '=https', '--fail', '--silent',
    '--show-error', '--max-time', '60', '--max-filesize', '67108864', url], { encoding: 'buffer', maxBuffer: 64 * 1024 ** 2 });
  return stdout;
}

// Original release for the negative test and data conversion. An npm package
// containing a live HTML app must never be loaded as a Ferae Worker.
export async function budgetApp(directory) {
  const path = join(directory, 'budget.tgz');
  const bytes = await readFile(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return download('https://registry.npmjs.org/@modelcontextprotocol/server-budget-allocator/-/server-budget-allocator-2.2.0.tgz');
  });
  assert.equal(sha(bytes), '9aa41ea254e04ac5a24c1a8b09207d34167fa34b686737df106bc4892dfbdcc6');
  assert.equal(createHash('sha512').update(bytes).digest('base64'),
    '8Y4pwr+8i2JRwErA/RC/BNW2Q6Na/5KTtmwFGg3ETull5Dp7TFJLEuybpT34G4ZAzn2IjEmfeNYDVBQBV+kLWw==');
  await save(path, bytes);
  return bytes;
}

// A one-release, data-only migration. Never import or evaluate the npm
// bundle. Discard every byte except five verified labels, ids and weights.
async function budgetFiles(directory) {
  const root = 'domain-sdk/examples/isolated-budget';
  const files = {};
  for (const name of ['plugin.json','NOTICE.txt','UPSTREAM-LICENSE.txt','ui/main.js']) files[name] = await readFile(join(root, name));
  assert.equal(sha(files['UPSTREAM-LICENSE.txt']), '0382b0057770ca05e9c350a50aa3b1c1fea84da0bc81d723bf00b9aa841be58a');
  if (directory) {
    const { unpackPlugin } = await import('../../server/plugins/archive.js');
    const artifact = await unpackPlugin(await budgetApp(directory), 'budget.tgz');
    const meta = JSON.parse(artifact.get('package/package.json'));
    assert.deepEqual([meta.name, meta.version, meta.license], ['@modelcontextprotocol/server-budget-allocator', '2.2.0', 'MIT']);
    const body = artifact.get('package/dist/server.js').toString('utf8');
    const section = /\nvar CATEGORIES = \[\n([^\[\]]{1,2048})\n\];/.exec(body);
    assert.ok(section);
    const row = /id: "([a-z]{1,32})",\s+name: "([A-Za-z& ]{1,64})",\s+color: "#[0-9a-f]{6}",\s+defaultPercent: (\d{1,3}),/g;
    const categories = Array.from(section[1].matchAll(row), ([, id, name, percent]) => [id, name, Number(percent)]);
    assert.equal(categories.length, 5);
    const line = 'const categories = ' + JSON.stringify(categories) + ';';
    const original = files['ui/main.js'].toString();
    const template = /^const categories = .+;$/m;
    assert.match(original, template);
    const converted = Buffer.from(original.replace(template, line));
    assert.ok(converted.equals(files['ui/main.js']), 'Upstream data differs from the reviewed offline Worker');
    files['ui/main.js'] = converted;
  }
  return files;
}

const exampleZip = files => Buffer.from(zipSync(files, { mtime: new Date(2020, 0, 1) }));
export async function budgetBundle(directory) {
  return exampleZip(await budgetFiles(directory));
}

async function save(path, data) {
  try { await writeFile(path, data, { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    assert.equal(sha(await readFile(path)), sha(data), 'Existing mirror differs. Choose a new directory.');
  }
}

export async function createCatalog(directory, {
  mirror = false, github = false, memory = false, budget = false, convertBudget = false, archiveCache,
} = {}) {
  const root = resolve(directory);
  await mkdir(root, { recursive: true, mode: 0o700 });
  // A test may keep the verified upstream bytes across checkouts. The
  // project examples and the assembled catalog always belong to this run.
  const cache = mirror && archiveCache ? resolve(archiveCache) : root;
  if (cache !== root) await mkdir(cache, { recursive: true, mode: 0o700 });
  const sources = [];
  async function local(id, title, version, bytes, metadata = {}) {
    const path = id + '.zip';
    await save(join(root, path), bytes);
    sources.push({ id, title, version, path, source: 'local', ecosystem: 'agent-plugin', sha256: sha(bytes), ...metadata });
  }
  function example(id, title, files, metadata) {
    const { version } = JSON.parse(files['plugin.json']);
    assert.ok(typeof version === 'string' && version.length > 0);
    return local(id, title, version, exampleZip(files), metadata);
  }
  const fixtures = [
    ['report', 'Anthropic skill-creator · Python 报告', 'tests/fixtures/plugin-skill-report',
      ['plugin.json', 'scripts/generate_report.py', 'LICENSE.txt']],
    ['csv', 'CSV 图表', 'domain-sdk/examples/isolated-csv', ['plugin.json', 'ui/main.js']],
    ['writing', 'Markdown 写作', 'domain-sdk/examples/isolated-writing', ['plugin.json', 'ui/main.js']],
  ];
  for (const [id, title, dir, names] of fixtures) {
    const files = Object.fromEntries(await Promise.all(names.map(async name => [name, await readFile(join(dir, name))])));
    if (id === 'report') assert.equal(sha(files['scripts/generate_report.py']),
      '13df7118a3c50c83c4c3250a606d5f2b20b25a3d44cbc392b3d669ec75281453');
    await example(id, title, files);
  }
  if (budget || convertBudget) {
    await example('budget', '预算分配 · Worker 改编', await budgetFiles(convertBudget ? root : undefined),
      { description: 'Data from @modelcontextprotocol/server-budget-allocator 2.2.0' });
  }
  if (memory) {
    const bytes = await readFile('work/platform-memory/memory.zip');
    assert.equal(sha(bytes), memoryPins.archive_sha256);
    await local('memory', 'MCP Memory · stdio', '2.2.4+ferae.1', bytes);
  }
  if (github && mirror) throw new Error('Choose --github or --mirror');
  for (const source of upstream) {
    const { id, title, repo, commit, entry, ecosystem } = source;
    if (github) sources.push({ ...source, source: 'github', version: commit });
    if (mirror) {
      const archive = join(cache, id + '.zip');
      const bytes = await readFile(archive).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return download(`https://codeload.github.com/${repo}/zip/${commit}`);
      });
      assert.equal(sha(bytes), source.sha256, repo);
      if (cache !== root) await save(archive, bytes);
      await local(id, title, commit, bytes, { entry, ecosystem, description: repo + '@' + commit });
    }
  }
  const file = join(root, 'catalog.json');
  await save(file, JSON.stringify({ schema_version: 1, sources }, null, 2) + '\n');
  return file;
}

if (import.meta.main ?? (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)) {
  const options = process.argv.slice(2);
  const directory = options.find(arg => !arg.startsWith('--')) ?? 'work/platform-catalog';
  console.log(await createCatalog(directory, {
    budget: options.includes('--budget'), convertBudget: options.includes('--convert-budget'),
    mirror: options.includes('--mirror'), github: options.includes('--github'), memory: options.includes('--memory'),
  }));
}
