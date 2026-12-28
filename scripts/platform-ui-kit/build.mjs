// Run from a clean Ferae checkout with its locked dependencies.
// node --import tsx scripts/platform-ui-kit/build.mjs work/ui-kit-release
import { existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { zipSync, unzipSync } from 'fflate';
import { sources, retrieve } from '../../server/platform/marketplace/sources.ts';
import { readImport } from '../../server/platform/marketplace/entries.ts';
import { normalizeImport } from '../../server/platform/marketplace/normalize.ts';

const sha = data => createHash('sha256').update(data).digest('hex');
const json = data => JSON.stringify(data, null, 2) + '\n';
const put = (path, bytes) => writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
const run = (bin, args) => execFileSync(bin, args, {
  env: { PATH: process.env.PATH, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', TSX_DISABLE_CACHE: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const git = (...args) => run('git', args);
const head = () => git('rev-parse', '--verify', 'HEAD').toString().trim();
const kit = 'ferae-ui-kit';
const verify = process.argv[2] === '--verify';
let scratch;
const entries = [
  ['isolated-csv', 'CSV 数据与图表', [{ name: 'plot_csv', required: false }]],
  ['isolated-writing', 'Markdown 写作', []],
];

let step = '参数与工作树';
async function build() {
  assert.equal(process.argv.length, 3);
  const commit = head();
  assert.match(commit, /^[a-f0-9]{40}$/);
  if (!verify) assert.equal(git('status', '--porcelain', '--untracked-files=no').length, 0);
  if (verify) scratch = mkdtempSync(join(tmpdir(), 'ferae-ui-kit-'));
  const out = verify ? join(scratch, 'check') : resolve(process.argv[2]);
  mkdirSync(out, { mode: 0o700 }); // Reject any existing output. Never merge releases.
  const root = join(realpathSync(out), kit);
  mkdirSync(root, { mode: 0o700 });
  const catalog = { schema_version: 1, sources: [] };
  const provenance = { product: 'Ferae', ...(existsSync('LICENSE') ? { repository: 'https://github.com/1GggG1/Ferae' } : {}), commit, packages: [] };

  for (const [name, title, tools] of entries) {
    step = name + ' 公开文件与 Git 版本';
    const dir = 'domain-sdk/examples/' + name;
    assert.deepEqual(readdirSync(dir, { recursive: true }).sort(), ['plugin.json', 'ui', 'ui/main.js']);
    const files = {};
    let version;
    for (const path of ['plugin.json', 'ui/main.js']) {
      const bytes = git('cat-file', 'blob', commit + ':' + dir + '/' + path);
      assert(readFileSync(join(dir, path)).equals(bytes));
      files[path] = sha(bytes);
      if (path === 'plugin.json') version = JSON.parse(bytes).version;
    }
    assert.ok(typeof version === 'string' && version.length > 0);
    step = name + ' 正式 domain pack';
    const path = name + '.zip';
    const output = join(root, path);
    // Same entry point and preload as npm run domain. No package manager or plugin execution.
    run(process.execPath, ['--import', 'tsx', '--import', './scripts/env-development.mjs',
      'domain-sdk/cli.ts', 'pack', dir, '--out', output]);
    const sha256 = sha(readFileSync(output));
    const id = name + '-' + sha256.slice(0, 16);
    catalog.sources.push({ id, title, description: name + ' · Ferae ' + commit.slice(0, 12),
      source: 'local', path, version, ecosystem: 'agent-plugin', sha256 });
    provenance.packages.push({ id, name, version, path, sha256,
      source: dir, files, frontend: 'ui/main.js', tools });
  }

  step = '正式本地目录、包类型和声明';
  process.env.FERAE_PLUGIN_CATALOG_FILE = join(root, 'catalog.json');
  put(process.env.FERAE_PLUGIN_CATALOG_FILE, json(catalog));
  const local = await sources();
  assert.equal(local.length, entries.length);
  for (const [i, row] of local.entries()) {
    const expected = provenance.packages[i];
    assert.equal(row.source, 'local');
    assert.equal(row.id, expected.id);
    assert.equal(row.path, expected.path);
    assert.equal(row.version, expected.version);
    const { data, filename } = await retrieve(row, expected.sha256);
    const pkg = normalizeImport(await readImport(data, filename));
    assert.equal(pkg.ecosystem, row.ecosystem);
    assert.equal(pkg.converted, false);
    assert.equal(pkg.model.name, expected.name);
    assert.equal(pkg.model.version, expected.version);
    assert.equal(pkg.model.domain.frontend, expected.frontend);
    assert.deepEqual(pkg.model.domain.tools, expected.tools);
    assert.deepEqual(pkg.model.domain.capabilities, []);
    assert(!pkg.model.execution && !pkg.model.tool_servers.length && !pkg.model.skills.length);
    assert.deepEqual(Object.fromEntries([...pkg.files].map(([file, bytes]) => [file, sha(bytes)])), expected.files);
  }
  step = '说明、摘要与离线包';
  put(join(root, 'SOURCE.json'), json(provenance));
  const readme = readFileSync(new URL('README.md', import.meta.url));
  if (!verify) assert(git('cat-file', 'blob', commit + ':scripts/platform-ui-kit/README.md').equals(readme));
  put(join(root, 'README.md'), readme);
  const names = ['README.md', 'SOURCE.json', 'catalog.json', ...catalog.sources.map(s => s.path)];
  const files = Object.fromEntries(names.map(name => [name, readFileSync(join(root, name))]));
  files.SHA256SUMS = Buffer.from(names.map(name => sha(files[name]) + '  ' + name + '\n').join(''));
  put(join(root, 'SHA256SUMS'), files.SHA256SUMS);
  const contents = Object.fromEntries(Object.entries(files).map(([name, bytes]) => [kit + '/' + name, bytes]));
  const archive = zipSync(contents, { mtime: new Date(2020, 0, 1) });
  const unpacked = unzipSync(archive);
  assert.deepEqual(Object.keys(unpacked).sort(), Object.keys(contents).sort());
  for (const [name, bytes] of Object.entries(contents)) assert.ok(bytes.equals(unpacked[name]));
  assert.equal(head(), commit);
  if (verify) {
    console.log('Ferae: both example plugins packed, re-imported and verified. No release files written.');
    return;
  }
  assert.equal(git('status', '--porcelain', '--untracked-files=no').length, 0);
  put(join(out, kit + '.zip'), archive);
  const receipt = sha(archive) + '  ' + kit + '.zip';
  put(join(out, kit + '.zip.sha256'), receipt + '\n');
  console.log(receipt);
}
build().catch(error => {
  const code = /^[A-Z0-9_]+$/.test(error.code ?? '') ? ' (' + error.code + ')' : '';
  console.error('未完成打包，请勿发布。检查' + step + code + '，修正后使用新的输出目录。');
  process.exitCode = 1;
}).finally(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});
