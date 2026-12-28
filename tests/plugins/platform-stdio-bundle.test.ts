import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { link, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import { pack, type Header } from 'tar-stream';
import { bundleStdio, readStdioLock, type StdioLock } from '../../domain-sdk/stdio-bundle/index.js';
import { unpackPlugin } from '../../server/plugins/archive.js';
import { normalizeImport } from '../../server/platform/marketplace/normalize.js';
import { digest } from '../../server/research/text.js';

const entry = 'dist/main.js', main = '@demo/notes';
const fakeKey = 'test-credential-marker';
type Member = Partial<Header> & { name: string; data?: string };
type Pin = StdioLock['releases'][number];
const pathOf = (pin: Pin) => pin.name.replace('/', '_') + '-' + pin.version + '.tgz';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'ferae-stdio-bundle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lock = (releases: Pin[]): StdioLock => ({ name: 'notes', server: main, entry, releases });
  async function release(name = main, manifest: object = {}, extra: Member[] = []) {
    const fail = `require("node:fs").writeFileSync(${JSON.stringify(join(dir, 'executed'))}, "unexpected")`;
    const metadata = { name, version: '1.2.3', license: 'MIT', bin: './' + entry,
      scripts: { prepare: `node -e '${fail}'` }, ...manifest };
    const tar = pack();
    tar.entry({ name: 'package/package.json' }, JSON.stringify(metadata));
    tar.entry({ name: 'package/LICENSE' }, 'Test license');
    tar.entry({ name: 'package/' + entry }, fail);
    for (const { data, ...header } of extra) tar.entry(header, Buffer.from(data ?? ''));
    tar.finalize();
    const chunks: Buffer[] = [];
    for await (const chunk of tar) chunks.push(Buffer.from(chunk as Uint8Array));
    const bytes = gzipSync(Buffer.concat(chunks));
    const pin = { name, version: '1.2.3', integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64') };
    await writeFile(join(dir, pathOf(pin)), bytes);
    return pin;
  }
  return { dir, lock, release };
}

test('locked npm releases preserve licenses, pin exact bytes and never run entry or prepare scripts', async t => {
  const { dir, release, lock } = await fixture(t);
  const root = await release(main, { dependencies: { alpha: '1.2.3' } });
  const a = await release('alpha', { dependencies: { bravo: '^2.0.0 || ^1.1.0' } });
  const b = await release('bravo', { peerDependencies: { alpha: '~1.2.1' } });
  const { zip, review } = await bundleStdio(lock([root, a, b]), dir);
  assert.deepEqual(await bundleStdio(lock([b, root, a]), dir), { zip, review });
  assert.equal(review.executed, false);
  assert.equal(review.archive_sha256, digest(zip));
  assert.deepEqual(review.releases.map(r => r.ignored_script_count), [1, 1, 1]);
  const files = await unpackPlugin(zip, 'notes.zip');
  assert.deepEqual(Object.keys(JSON.parse(files.get('plugin.json')!.toString()).extensions), ['ferae-execution']);
  assert.equal(files.get('LICENSE')?.toString(), 'Test license');
  assert.deepEqual(files.get('deps/dependency0.tgz'), await readFile(join(dir, pathOf(a))));
  const tool = normalizeImport(files).model.execution!.tools[0];
  assert.deepEqual([tool.name, tool.entry, tool.runtime, tool.stdio], ['notes', entry, 'node', true]);
  assert.deepEqual(tool.dependencies.map(d => d.name), ['alpha', 'bravo']);
  assert.ok(!(await readdir(dir)).includes('executed'));
});

test('missing, substituted, duplicated or incompatible identities cannot be bundled', async t => {
  const { dir, release, lock } = await fixture(t);
  const root = await release(main, { dependencies: { required: '^2.0.0' } });
  const dep = await release('required');
  await assert.rejects(bundleStdio(lock([root]), dir), /Missing/);
  await assert.rejects(bundleStdio(lock([root, dep]), dir), /incompatible/);
  await assert.rejects(bundleStdio(lock([root, root]), dir), /duplicate/);
  await assert.rejects(bundleStdio(lock([root, ...Array(17).fill(dep)]), dir), /lock/);
  await assert.rejects(bundleStdio(lock([{ ...root, integrity: dep.integrity }]), dir), /integrity/);
  await assert.rejects(bundleStdio(lock([{ ...root, version: 'latest' }]), dir), /lock/);
  await assert.rejects(bundleStdio({ ...lock([root]), entry: '../main.js' }, dir), /lock/);
  await assert.rejects(bundleStdio({ ...lock([root]), entry: 'other.js' }, dir), /bin/);
  await assert.rejects(bundleStdio(lock([await release(main, { name: 'foreign' })]), dir), /identity/);
  await assert.rejects(bundleStdio(lock([await release(main, { version: '9.0.0' })]), dir), /identity/);
  await assert.rejects(bundleStdio(lock([await release(), dep]), dir), /outside/);
  await assert.rejects(bundleStdio(lock([await release(main, { scripts: { postinstall: 'exit 0' } })]), dir), /hooks/);
});

test('archive paths, native files, reserved components and credentials are checked in every release', async t => {
  const { dir, release, lock } = await fixture(t);
  const root = await release(main, { dependencies: { library: '^1' } });
  for (const member of [
    { name: 'package/../escaped.js' }, { name: 'outside.js' },
    { name: 'package/link.js', type: 'symlink' as const, linkname: 'dist/main.js' },
    { name: 'package/dist/MAIN.js' }, { name: 'package/node_modules/other.js' },
    { name: 'package/native.node' }, { name: 'package/.npmrc' },
    { name: 'package/config.json', data: JSON.stringify({ client_secret: fakeKey }) },
    { name: 'package/env.txt', data: 'API_KEY=' + fakeKey },
    { name: 'package/data.json', data: '{"api\\u004bey":"' + fakeKey + '"}' },
    { name: 'package/test.js', data: `const apiKey = "${fakeKey}"` },
    { name: 'package/test.js', data: `const endpoint = "https://example.invalid/?token=${fakeKey}"` },
    { name: 'package/test.js', data: 'const pem = "-----BEGIN PRIVATE KEY-----"' },
  ]) {
    const bad = await release('library', {}, [member]);
    await assert.rejects(bundleStdio(lock([root, bad]), dir), (e: Error) => !e.message.includes(fakeKey));
  }
  for (const path of ['plugin.json', 'mcp.json', 'skills/note/SKILL.md', 'deps/dependency0.tgz']) {
    const pin = await release(main, {}, [{ name: 'package/' + path }]);
    await assert.rejects(bundleStdio(lock([pin]), dir));
  }
});

test('bounded local reads reject symlinks, hardlinks, oversized archives and duplicate JSON keys', async t => {
  const { dir, release, lock } = await fixture(t);
  const pin = await release();
  const path = join(dir, pathOf(pin)), moved = join(dir, 'linked.tgz');
  await rename(path, moved);
  await symlink(moved, path);
  await assert.rejects(bundleStdio(lock([pin]), dir), /links/);
  await rm(path);
  await link(moved, path);
  await assert.rejects(bundleStdio(lock([pin]), dir), /size/);
  await rm(moved);
  await truncate(path, 16 * 1024 ** 2 + 1);
  await assert.rejects(bundleStdio(lock([pin]), dir), /size/);
  const json = join(dir, 'lock.json');
  await writeFile(json, '{"name":"other",' + JSON.stringify(lock([pin])).slice(1));
  await assert.rejects(readStdioLock(json), /Repeated/);
});

test('CLI writes a private new ZIP, never overwrites or prints paths, script content or credential values', async t => {
  const { dir, release, lock } = await fixture(t);
  const json = join(dir, fakeKey + '.json'), out = join(dir, 'notes-1.2.3.zip');
  const args = ['--import', 'tsx', 'domain-sdk/stdio-bundle/cli.ts', json, dir, '--out'];
  const cli = async () => {
    const result = await new Promise<{ failed: boolean; stdout: string; stderr: string }>(resolve => {
      execFile(process.execPath, [...args, out], (err, stdout, stderr) => resolve({ failed: !!err, stdout, stderr }));
    });
    const output = result.stdout + result.stderr;
    assert.ok(!output.includes(fakeKey) && !output.includes(dir));
    return { failed: result.failed, stdout: result.stdout };
  };
  await writeFile(json, JSON.stringify(lock([await release()])));
  const first = await cli();
  assert.equal(first.failed, false);
  assert.equal((await stat(out)).mode & 0o777, 0o600);
  const before = await readFile(out);
  assert.equal(JSON.parse(first.stdout).archive_sha256, digest(before));
  assert.deepEqual(await cli(), { failed: true, stdout: '' });
  assert.deepEqual(await readFile(out), before);
  if (process.platform === 'linux') {
    const full = await open('/dev/full', 'w');
    try {
      const child = spawn(process.execPath, [...args, join(dir, 'another.zip')], { stdio: ['ignore', full.fd, 'pipe'] });
      let errors = '';
      child.stderr!.on('data', data => { errors += data.toString(); });
      const code = await new Promise((resolve, reject) => child.once('error', reject).once('close', resolve));
      assert.equal(code, 1);
      assert.ok(!errors.includes(fakeKey) && !errors.includes(dir));
    } finally { await full.close(); }
  }
  await writeFile(json, JSON.stringify(lock([await release(main, { apiKey: fakeKey })])));
  assert.deepEqual(await cli(), { failed: true, stdout: '' });
  assert.ok(!(await readdir(dir)).some(name => name.startsWith('.stdio-') || name === 'executed'));
});
