// Rebuild the reviewed MCP package without npm install, lifecycle scripts,
// dynamic version selection, or any network inside the plugin process.
import assert from 'node:assert/strict';
import memoryPins from '../fixtures/plugin-memory/artifacts.json' with { type: 'json' };
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { zipSync } from 'fflate';
import { inspectPackage, pluginSchema } from '../../server/plugins/adapters.js';
import { unpackPlugin } from '../../server/plugins/archive.js';
import { executePlugin } from '../../server/platform/execution/index.js';
import { digest } from '../../server/research/text.js';

const target = resolve('work/platform-memory');
const get = promisify(execFile);

async function download({ name, version, integrity }) {
  assert.match(name, /^(?:@[a-z0-9-]+\/)?[a-z0-9-]+$/u);
  assert.match(version, /^\d+\.\d+\.\d+$/u);
  const filename = name.split('/').at(-1) + '-' + version + '.tgz';
  const key = join(target, name.replace('/', '_') + '-' + version + '.tgz');
  let cached = true;
  const bytes = await readFile(key).catch(async error => {
    if (error.code !== 'ENOENT') throw error;
    cached = false;
    const url = 'https://registry.npmjs.org/' + name + '/-/' + filename;
    const { stdout } = await get('curl', ['--disable', '--proto', '=https', '--fail', '--silent', '--show-error',
      '--max-time', '60', '--max-filesize', '16777216', url], { encoding: 'buffer', maxBuffer: 16 * 1024 ** 2 });
    return stdout;
  });
  assert.equal('sha512-' + createHash('sha512').update(bytes).digest('base64'), integrity, filename);
  if (!cached) await writeFile(key, bytes, { flag: 'wx', mode: 0o600 });
  return bytes;
}

test('pinned upstream memory server runs in an offline sandbox and reads its private empty graph', async t => {
  await mkdir(target, { recursive: true, mode: 0o700 });
  const lock = JSON.parse(await readFile(new URL('../fixtures/plugin-memory/releases.json', import.meta.url), 'utf8'));
  const files = new Map();
  const dependencies = [];
  for (const item of lock) {
    const bytes = await download(item);
    const { name, version } = item;
    if (name === '@modelcontextprotocol/server-memory') {
      for (const [key, data] of await unpackPlugin(bytes, 'server.tgz')) {
        assert.ok(key.startsWith('package/'));
        files.set(key.slice('package/'.length), data);
      }
    } else {
      const path = 'deps/dependency' + dependencies.length + '.tgz';
      files.set(path, bytes);
      dependencies.push({ name, version, path, sha256: digest(bytes) });
    }
  }
  const tool = { name: 'memory', entry: 'dist/index.js', runtime: 'node', stdio: true, dependencies };
  files.set('plugin.json', Buffer.from(JSON.stringify({
    $schema: pluginSchema, name: 'memory', version: '2.2.4',
    extensions: { 'ferae-execution': { schema_version: 1, tools: [tool] } },
  })));
  const archive = Buffer.from(zipSync(Object.fromEntries(files), { level: 0, mtime: new Date(2026, 0, 1, 8) }));
  assert.equal(digest(archive), memoryPins.archive_sha256);
  await writeFile(join(target, 'memory.zip'), archive, { mode: 0o600 });
  const checked = await unpackPlugin(archive, 'memory.zip');
  const packageDigest = digest(JSON.stringify([...checked.keys()].sort().map(path => ({
    path, size: checked.get(path).length, sha256: digest(checked.get(path)),
  }))));
  assert.equal(packageDigest, memoryPins.package_sha256);
  const request = { files: checked, packageDigest, model: inspectPackage(checked), tool: 'memory',
    inputs: {}, signal: t.signal, authorize: async () => {} };
  const list = await executePlugin({ ...request, mcp: { action: 'list' } });
  assert.equal(list.exit_code, 0);
  assert.equal(list.mcp.tools.length, 9);
  assert.deepEqual(list.mcp.unsupported, []);
  assert.equal(list.mcp.catalog_digest, '81db469bfe6897e108345dcc105ac2e5d52cbef6975d361b87adb7a131f923f7');
  const call = await executePlugin({ ...request, mcp: {
    action: 'call', name: 'read_graph', arguments: {}, catalog_digest: list.mcp.catalog_digest,
  } });
  assert.equal(call.exit_code, 0);
  assert.equal(call.mcp.error, undefined);
  assert.deepEqual(JSON.parse(call.mcp.text.split('\n').at(-1)), { entities: [], relations: [] });
  assert.deepEqual(call.dependencies, dependencies);
  t.diagnostic(JSON.stringify({ packageDigest, catalog: list.mcp.catalog_digest, tools: list.mcp.tools.map(t => t.name),
    list_ms: list.execution_ms, call_ms: call.execution_ms, file: join(target, 'memory.zip') }));
});
