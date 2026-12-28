import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { zipSync } from 'fflate';
import { bundlePython, readPythonLock, type PythonLock } from '../../domain-sdk/python-bundle/index.js';
import { normalizeImport } from '../../server/platform/marketplace/normalize.js';
import { unpackPlugin } from '../../server/plugins/archive.js';
import { digest } from '../../server/research/text.js';

const dir = 'notes-1.2.dist-info/';
const record = dir + 'RECORD';
const key = 'wheel-test-only';
const metadata = 'Metadata-Version: 2.4\nName: Notes\nVersion: 1.2\nRequires-Python: >=3.9\nLicense-File: LICENSE\n';
const wheel = 'Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n';
const entry = '[console_scripts]\nnotes = notes.cli:main\n';

async function cache(t: TestContext) {
  const folder = await mkdtemp(join(await realpath(tmpdir()), 'wheel-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  async function release(changes: Record<string, string> = {}, dependency = false) {
    const name = dependency ? 'extras' : 'notes';
    const prefix = name + '-1.2.dist-info/';
    const file = name + '-1.2-py3-none-any.whl';
    const tables: Record<string, string> = {
      [prefix + 'METADATA']: metadata.replace('Name: Notes', 'Name: ' + name),
      [prefix + 'WHEEL']: wheel, [prefix + 'licenses/LICENSE']: 'Test license.',
      [name + '/__init__.py']: '',
      [name + '/cli.py']: 'open(' + JSON.stringify(join(folder, 'unexpected')) + ', "w").write("unexpected")',
      ...(!dependency && { [prefix + 'entry_points.txt']: entry }),
      ...changes,
    };
    const index = prefix + 'RECORD';
    tables[index] ??= [...Object.entries(tables).map(([path, data]) =>
      [path, 'sha256=' + createHash('sha256').update(data).digest('base64url'), Buffer.byteLength(data)].join(',')),
    index + ',,', ''].join('\n');
    const files = Object.entries(tables).map(([path, data]) => [path, Buffer.from(data)]);
    const data = Buffer.from(zipSync(Object.fromEntries(files)));
    await writeFile(join(folder, file), data);
    return { file, name, version: '1.2', sha256: digest(data) };
  }
  const lock = (...wheels: PythonLock['wheels']): PythonLock => ({
    name: 'notes', distribution: 'Notes', python: '3.13', command: 'notes', target: 'notes.cli:main',
    inputs: ['notes.md'], outputs: ['result.html'], args: ['-o', '/output/result.html', '/input/notes.md'], wheels,
  });
  return { folder, lock, release };
}

test('pure wheels retain exact license bytes, deterministic dependencies and file scope without invoking imports', async t => {
  const { folder, release, lock } = await cache(t);
  const primary = await release({ [dir + 'METADATA']: metadata + [
    'Requires-Dist: extras>=1.1,<2.0',
    'Requires-Dist: omitted; python_version < "3.10"',
    'Requires-Dist: disabled; extra == "testing"',
  ].join('\n') });
  const extra = await release({}, true);
  const result = await bundlePython(lock(primary, extra), folder);
  assert.deepEqual(await bundlePython(lock(extra, primary), folder), result);
  assert.equal(result.review.executed, false);
  assert.equal(result.review.network, 'none');
  assert.deepEqual(result.review.releases[1].license_files, [dir + 'licenses/LICENSE']);
  const files = await unpackPlugin(result.zip, 'package.zip');
  assert.deepEqual(Object.keys(JSON.parse(files.get('plugin.json')!.toString()).extensions), ['ferae-execution']);
  assert.deepEqual(files.get('wheels/' + primary.file), await readFile(join(folder, primary.file)));
  const tool = normalizeImport(files).model.execution!.tools[0];
  assert.equal(tool.runtime, 'python');
  assert.deepEqual(tool.args, lock(primary).args);
  assert.deepEqual(tool.inputs, ['notes.md']);
  assert.deepEqual(tool.outputs, ['result.html']);
  assert.equal(tool.dependencies.length, 2);
  assert.ok(!(await readdir(folder)).includes('unexpected'));
});

test('pins bind distribution, interpreter, entry, exact bytes and label without following paths', async t => {
  const { folder, release, lock } = await cache(t);
  const pin = await release();
  const source = lock(pin);
  for (const changes of [
    { target: 'notes.cli:other' }, { command: 'another' }, { distribution: 'other' },
    { target: 'notes.cli:main()' }, { python: '3.13;pass' }, { inputs: ['../notes.md'] },
    { args: [...source.args, '/etc/passwd'] }, { args: [...source.args, '--api-key=' + key] },
    { wheels: [{ ...pin, sha256: '0'.repeat(64) }] }, { wheels: [{ ...pin, file: '../' + pin.file }] },
    { wheels: [pin, pin] }, { wheels: [pin, { ...pin, name: 'NOTES', file: 'a.whl' }] },
  ]) await assert.rejects(bundlePython({ ...source, ...changes }, folder));
  const link = 'linked.whl';
  await symlink(join(folder, pin.file), join(folder, link));
  await assert.rejects(bundlePython(lock({ ...pin, file: link }), folder), /links/);
  const config = join(folder, 'lock.json');
  await writeFile(config, '{"name":"first",' + JSON.stringify(source).slice(1));
  await assert.rejects(readPythonLock(config), /Repeated/);
});

test('RECORD, WHEEL, METADATA and entry_points are verified independently of a correct archive pin', async t => {
  const { folder, release, lock } = await cache(t);
  const mutations: Record<string, string>[] = [
    { [record]: record + ',,\n' }, { [record]: [record, record].map(path => path + ',,').join('\n') },
    { [record]: 'notes/cli.py,sha256=invalid,20\n' }, { [dir + 'WHEEL']: wheel + 'Tag: cp313-none-any\n' },
    { [dir + 'WHEEL']: wheel.replace('true', 'false') },
    { [dir + 'METADATA']: metadata + 'Name: duplicate\n' },
    { [dir + 'METADATA']: metadata.replace('1.2', '1.3') },
    { [dir + 'METADATA']: metadata.replace('>=3.9', '>=3.14') },
    { [dir + 'METADATA']: metadata.replace('LICENSE', 'OTHER') },
    { [dir + 'entry_points.txt']: entry + 'notes = notes.cli:other\n' },
    { [dir + 'entry_points.txt']: entry.replace('console_scripts', 'gui_scripts') },
    { 'notes/cli/__init__.py': '' }, { 'notes.py': 'pass' }, { [dir + 'licenses/LICENSE']: ' ' },
  ];
  for (const changes of mutations) await assert.rejects(bundlePython(lock(await release(changes)), folder));
});

test('no active dependency can be absent, extra, incompatible, ambiguous or dynamically fetched', async t => {
  const { folder, release, lock } = await cache(t);
  const extra = await release({}, true);
  await assert.rejects(bundlePython(lock(await release(), extra), folder), /outside/);
  for (const req of ['missing', 'extras>=2', 'extras; sys_platform == "win32"', 'extras @ https://example.invalid/f.whl']) {
    const primary = await release({ [dir + 'METADATA']: metadata + 'Requires-Dist: ' + req });
    await assert.rejects(bundlePython(lock(primary, extra), folder));
  }
  const collision = await release({ 'notes/unexpected.py': 'raise RuntimeError' }, true);
  await assert.rejects(bundlePython(lock(await release(), collision), folder), /Overlapping/);
});

test('wheels reject startup hooks, private paths, native code, credentials and unknown files', async t => {
  const { folder, release, lock } = await cache(t);
  for (const path of ['setup.py', 'notes.pth', 'notes/private.pem', 'notes/__pycache__/x.py', 'other.dist-info/WHEEL',
    'sitecustomize.py', 'usercustomize.py', 'notes.data/scripts/setup.py', 'notes/x.so', 'notes/x.pyd',
    'notes/x.pyc', 'notes/.env', 'notes/../escape.py', 'notes/CLI.py']) {
    await assert.rejects(bundlePython(lock(await release({ [path]: 'raise RuntimeError' })), folder));
  }
  for (const code of [`service_token = "${key}"`, `api_key = "${key}"`, `token = '${key}'`, `GITHUB_TOKEN = "${key}"`,
    `CLIENT_SECRET: str = "${key}"`, `url = 'https://example.invalid/?token=${key}'`]) {
    await assert.rejects(bundlePython(lock(await release({ 'notes/cli.py': code })), folder),
      (err: Error) => err.message.includes('credentials') && !err.message.includes(key));
  }
});
