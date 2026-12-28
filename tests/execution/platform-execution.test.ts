import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { zipSync } from 'fflate';
import { pack } from 'tar-stream';
import { HttpError } from '../../server/errors.js';
import { inspectPackage, pluginSchema } from '../../server/plugins/adapters.js';
import { executePlugin, inspectExecution, probePluginEnvironment, type PluginRequest } from '../../server/platform/execution/index.js';
import { prepare } from '../../server/platform/execution/prepare.js';
import { run } from '../../server/platform/execution/runner.js';
import { digest } from '../../server/research/text.js';

function request(files: Map<string, Buffer>, inputs: Record<string, Buffer> = {}, name = 'run'): PluginRequest {
  const index = [...files.keys()].sort().map(path => {
    const bytes = files.get(path)!;
    return { path, size: bytes.length, sha256: digest(bytes) };
  });
  return {
    files, packageDigest: digest(JSON.stringify(index)), model: inspectPackage(files), tool: name, inputs,
    authorize: async () => {}, signal: new AbortController().signal,
  };
}

function program(code: string, overrides: Record<string, unknown> = {}, deps: Record<string, Buffer> = {}) {
  const tool = { name: 'run', runtime: 'python', entry: 'scripts/run.py', ...overrides };
  const manifest = { $schema: pluginSchema, name: 'safe-test', extensions: {
    'ferae-execution': { schema_version: 1, tools: [tool] },
  } };
  return request(new Map(Object.entries({
    'plugin.json': Buffer.from(JSON.stringify(manifest)), 'scripts/run.py': Buffer.from(code), ...deps,
  })));
}

const status = await probePluginEnvironment();
const required = process.env.FERAE_PLUGIN_REQUIRE_SANDBOX === '1';
const linux = { skip: !status.available && !required ? status.reason! : false };

test('sandbox probe executes a real policy and never downgrades an unavailable environment', async () => {
  if (!status.available) {
    assert.equal(required, false, status.reason ?? 'missing sandbox');
    assert.deepEqual(status.programs, []);
    await assert.rejects(executePlugin(program('print("unexpected execution")')), { code: 'plugin_runner_unavailable' });
  } else {
    assert.equal(status.kind, 'bubblewrap');
    for (const runtime of ['python', 'sh', 'node', 'wc']) assert.ok(status.programs.includes(runtime));
  }
  await assert.rejects(executePlugin({ ...program('print(1)'), environment: { kind: 'unknown' } as never }),
    { code: 'plugin_runner_unavailable' });
});

test('exact component and pinned byte checks precede dispatch and file staging', async () => {
  const job = program('print("must not run")', { inputs: ['one.csv'] });
  const invalid = { code: 'plugin_package_invalid' };
  await assert.rejects(executePlugin(job), invalid);
  await assert.rejects(executePlugin({ ...job, inputs: { 'one.csv': Buffer.alloc(0), 'extra': Buffer.alloc(0) } }), invalid);
  await assert.rejects(executePlugin({ ...job, tool: 'another' }), { code: 'plugin_tool_denied' });
  await assert.rejects(executePlugin({ ...job, mcp: { action: 'list' } }), { code: 'plugin_tool_denied' });
  await assert.rejects(executePlugin({ ...job, inputs: { 'one.csv': Buffer.alloc(8 * 1024 ** 2 + 1) } }),
    { code: 'input_too_large' });
  const error = new HttpError(403, 'revoked', 'access changed');
  await assert.rejects(executePlugin({ ...job, inputs: { 'one.csv': Buffer.alloc(0) },
    authorize: async () => { throw error; } }), error);
  job.files.get('scripts/run.py')!.write('X');
  await assert.rejects(executePlugin({ ...job, inputs: { 'one.csv': Buffer.alloc(0) } }), invalid);
});

test('unmodified Anthropic skill report script produces a file and does not publish on a script failure', linux, async () => {
  const files = new Map<string, Buffer>();
  for (const path of ['plugin.json', 'LICENSE.txt', 'scripts/generate_report.py']) {
    files.set(path, await readFile(new URL('../fixtures/plugin-skill-report/' + path, import.meta.url)));
  }
  const inputs = { 'history.json': Buffer.from('{"history":[{"iteration":1,"description":"A < B"}]}') };
  const job = request(files, inputs, 'generate_report');
  const success = await executePlugin(job);
  assert.equal(success.exit_code, 0);
  assert.match(success.stderr, /Report written to \/output\/report.html/);
  assert.match(success.outputs['report.html'].toString(), /A &lt; B/);
  inputs['history.json'] = Buffer.from('{"history":[]}');
  const failure = await executePlugin(job);
  assert.notEqual(failure.exit_code, 0);
  assert.match(failure.stderr, /ValueError/);
  assert.deepEqual(Object.keys(failure.outputs), []);
});

test('non-root Python sees only approved input bytes, no host secrets, sockets, links or extra host writes', linux, async t => {
  const prior = process.env.PLUGIN_TEST_CANARY;
  process.env.PLUGIN_TEST_CANARY = 'never-inherit';
  t.after(() => {
    if (prior === undefined) delete process.env.PLUGIN_TEST_CANARY;
    else process.env.PLUGIN_TEST_CANARY = prior;
  });
  const job = program(`
import os, sys, socket, resource
from pathlib import Path
assert os.getuid() != 0
assert not any(k in os.environ for k in ('PLUGIN_TEST_CANARY', 'DATABASE_URL', 'MASTER_KEY', 'HTTP_PROXY'))
assert os.environ['FERAE_INPUT_DIR'] == os.environ['VIBE_INPUT_DIR'] == '/input'
assert os.environ['FERAE_OUTPUT_DIR'] == os.environ['VIBE_OUTPUT_DIR'] == '/output'
assert set(os.listdir('/input')) == {'a.csv'}
assert not any(os.path.exists(p) for p in ('/home', '/etc/passwd', '/run/docker.sock', '/workspace', '/proc/1/root/workspace'))
assert resource.getrlimit(resource.RLIMIT_NOFILE) == (64,64)
assert resource.getrlimit(resource.RLIMIT_AS) == (512*1024**2,512*1024**2)
for action in (
    lambda: socket.socket(socket.AF_INET), lambda: socket.socket(socket.AF_UNIX),
    lambda: Path('/input/a.csv').write_bytes(b'change'), lambda: Path('/output/extra.txt').touch(),
    lambda: Path('/plugin/scripts/run.py').write_bytes(b'change'),
    lambda: os.symlink('/proc/1/environ', '/output/symlink'),
    lambda: os.unlink('/output/result.csv'), lambda: os.fork(),
):
    try: action()
    except OSError: continue
    raise RuntimeError("forbidden action succeeded")
Path('/output/result.csv').write_bytes(Path('/input/a.csv').read_bytes())
print("isolated")
print("diagnostic", file=sys.stderr)
`, { inputs: ['a.csv'], outputs: ['result.csv'] });
  const bytes = Buffer.from('immutable');
  job.inputs = { 'a.csv': bytes };
  job.authorize = async () => { bytes.fill(0); };
  const result = await executePlugin(job);
  assert.equal(result.exit_code, 0, result.stderr);
  assert.equal(result.stdout, 'isolated\n');
  assert.equal(result.stderr, 'diagnostic\n');
  assert.equal(result.outputs['result.csv'].toString(), 'immutable');
});

test('Node, sh and declared CLI have explicit, binary-safe I/O and no command interpolation', linux, async () => {
  const source = Buffer.from([0, 1, 254, 255, 10]);
  const io = { inputs: ['data.bin'], outputs: ['result.bin'] };
  const inputs = { 'data.bin': source };
  for (const [runtime, code] of [
    ['node', 'const fs=require("fs"); fs.writeFileSync("/output/result.bin",fs.readFileSync("/input/data.bin"));'],
    ['sh', 'cat /input/data.bin > /output/result.bin'],
  ]) {
    const result = await executePlugin({ ...program(code, { ...io, runtime }), inputs });
    assert.equal(result.exit_code, 0, result.stderr);
    assert.deepEqual(result.outputs['result.bin'], source);
  }
  const job = program('unused', { ...io, runtime: 'cli', entry: 'wc', args: ['-c', '/input/data.bin'] });
  const result = await executePlugin({ ...job, inputs });
  assert.equal(result.exit_code, 0, result.stderr);
  assert.equal(result.outputs['result.bin'].toString(), '5 /input/data.bin\n');
});

test('offline dependencies require an exact name, version and hash and do not execute install hooks', linux, async () => {
  const wheel = Buffer.from(zipSync({
    'math_dep.py': Buffer.from('answer=42'),
    'math_dep-1.0.dist-info/METADATA': Buffer.from('Metadata-Version: 2.1\nName: math-dep\nVersion: 1.0\n'),
    'math_dep-1.0.dist-info/WHEEL': Buffer.from('Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n'),
  }));
  const dep = { name: 'math-dep', version: '1.0', path: 'vendor/math.whl', sha256: digest(wheel) };
  const input = { [dep.path]: wheel };
  const python = program('import math_dep; print(math_dep.answer)', { dependencies: [dep] }, input);
  const result = await executePlugin(python);
  assert.equal(result.exit_code, 0, result.stderr);
  assert.equal(result.stdout, '42\n');
  assert.deepEqual(result.dependencies, [dep]);
  const invalid = program('pass', { dependencies: [{ ...dep, version: '1.1' }] }, input);
  await assert.rejects(executePlugin(invalid), { code: 'plugin_package_invalid' });

  const tar = pack();
  tar.entry({ name: 'package/package.json' }, JSON.stringify({
    name: 'math-dep', version: '1.0.0', main: 'index.js', scripts: { postinstall: 'exit 13' },
  }));
  tar.entry({ name: 'package/index.js' }, 'module.exports = 42;');
  tar.finalize();
  const parts: Buffer[] = [];
  for await (const part of tar) parts.push(part as Buffer);
  const npm = gzipSync(Buffer.concat(parts));
  const npmDep = { ...dep, path: 'vendor/math.tgz', version: '1.0.0', sha256: digest(npm) };
  const node = program('console.log(require("math-dep"))', {
    runtime: 'node', dependencies: [npmDep],
  }, { [npmDep.path]: npm });
  const output = await executePlugin(node);
  assert.equal(output.exit_code, 0, output.stderr);
  assert.equal(output.stdout, '42\n');
});

async function temporary(t: TestContext) {
  await mkdir('work', { recursive: true });
  const dir = await mkdtemp(join(process.cwd(), 'work/execution-test-'));
  const old = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  t.after(async () => {
    if (old === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = old;
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test('cancellation, mid-run revocation and timeout close a live process and discard staged outputs', linux, async t => {
  const dir = await temporary(t);
  const slow = program('import time; print("ready",flush=True); time.sleep(10)');
  for (const mode of ['cancel', 'revoke']) {
    let active = true;
    const controller = new AbortController();
    const error = new HttpError(409, mode, mode);
    const operation = executePlugin({ ...slow, signal: controller.signal, authorize: async () => {
      if (!active) throw error;
    } });
    const rejects = assert.rejects(operation, error);
    let ready = false;
    for (let i = 0; i < 150 && !ready; i++) {
      const [stage] = await readdir(dir);
      if (stage) ready = await readFile(join(dir, stage, 'stream.out'), 'utf8')
        .then(out => out.includes('ready')).catch(() => false);
      if (!ready) await delay(25);
    }
    assert.equal(ready, true);
    if (mode === 'cancel') controller.abort(error);
    else active = false;
    await rejects;
    assert.deepEqual(await readdir(dir), []);
  }
  await assert.rejects(executePlugin(program('import time; time.sleep(10)', { timeout_ms: 400 })), { code: 'plugin_timeout' });
  assert.deepEqual(await readdir(dir), []);
});

// The supervisor observes a particular staging directory. Use the exact same
// directory in the child. This worker does not create a Unix socket, so it
// must not reapply the test harness's socket path shortening.
function localWorker(directory: string, source: string) {
  return {
    args: ['--import', 'tsx', '--input-type=module', '--eval', source],
    env: { PATH: process.env.PATH, TMPDIR: directory, TEMP: directory, NODE_ENV: 'test', TSX_DISABLE_CACHE: '1' },
  };
}

test('the local worker and its supervisor share a long staging path', async t => {
  const root = await temporary(t);
  const dir = await mkdtemp(join(root, 'independent-execution-fixture-'.repeat(3)));
  const task = localWorker(dir, `
    import assert from 'node:assert/strict';
    import { tmpdir } from 'node:os';
    assert.equal(tmpdir(), process.argv[1]);
  `);
  const child = spawn(process.execPath, [...task.args, dir], {
    env: task.env, stdio: ['ignore', 'ignore', 'inherit'], signal: t.signal,
  });
  assert.deepEqual(await once(child, 'close'), [0, null]);
  assert.deepEqual(await readdir(dir), []);
});

test('killing the local Node worker stops its sandbox and removes the staged inputs, logs and outputs', linux, async t => {
  const dir = await temporary(t);
  const job = program(`
import time
from pathlib import Path
Path("/output/data.txt").write_bytes(Path("/input/data.txt").read_bytes())
print("running", flush=True)
time.sleep(10)
`, { inputs: ['data.txt'], outputs: ['data.txt'], timeout_ms: 10_000 });
  const worker = `
    import { executePlugin } from './server/platform/execution/index.ts';
    const files = new Map(${JSON.stringify([...job.files].map(([path, bytes]) => [path, bytes.toString()]))}
      .map(([key, data]) => [key, Buffer.from(data)]));
    await executePlugin({ files, tool: 'run', packageDigest: '${job.packageDigest}',
      inputs: { 'data.txt': Buffer.from('private') }, signal: new AbortController().signal, authorize: async () => {} });
  `;
  const harness = fileURLToPath(new URL('./platform-execution-worker-death.py', import.meta.url));
  const task = localWorker(dir, worker);
  const child = spawn('/usr/bin/python3', ['-I', '-B', '-S', harness, process.execPath, ...task.args], {
    stdio: ['ignore', 'ignore', 'inherit'], signal: t.signal, env: task.env,
  });
  assert.deepEqual(await once(child, 'close'), [0, null]);
  assert.deepEqual(await readdir(dir), []);
});

test('a worker lost before the parent-death guard is armed cannot start a plugin or clear sibling stages', linux, async t => {
  const dir = await temporary(t);
  const cwd = await mkdtemp(join(dir, 'ferae-plugin-'));
  const sibling = await mkdtemp(join(dir, 'ferae-plugin-'));
  await writeFile(join(cwd, 'request.json'), '{}');
  await writeFile(join(sibling, 'stream.out'), 'another worker');
  const launcher = fileURLToPath(new URL('../../server/platform/execution/runner.py', import.meta.url));
  // A mismatched parent simulates adoption before Python has registered prctl.
  const child = spawn('/usr/bin/python3', ['-I', '-B', '-S', launcher, process.execPath, '--local-feed', String(process.ppid)], {
    cwd, stdio: ['ignore', 'ignore', 'inherit'], env: { PATH: '/usr/bin:/bin' }, signal: t.signal,
  });
  assert.deepEqual(await once(child, 'close'), [1, null]);
  assert.deepEqual((await readdir(dir)).map(name => join(dir, name)), [sibling]);
  assert.equal(await readFile(join(sibling, 'stream.out'), 'utf8'), 'another worker');
});

test('missing artifacts, oversized diagnostics and post-execution authorization failures cannot return a result', linux, async t => {
  const dir = await temporary(t);
  await assert.rejects(executePlugin(program('pass', { outputs: ['declared.csv'] })), { code: 'plugin_missing_output' });
  await assert.rejects(executePlugin(program('print("x"*300000)')), { code: 'plugin_output_limit' });
  const denied = new HttpError(403, 'access_changed', 'revoked');
  let observed = false;
  const authorize = async () => {
    const stage = await readdir(dir);
    if (stage.length) observed = true;
    if (observed && !stage.length) throw denied;
  };
  await assert.rejects(executePlugin({ ...program('print("complete")'), authorize }), denied);
  assert.deepEqual(await readdir(dir), []);
});

const stdio = `
import json, sys
for line in sys.stdin:
    req = json.loads(line)
    name = req['method']
    if 'id' not in req: continue
    reply = {'jsonrpc':'2.0','id':req['id']}
    if name == 'initialize':
        reply['result'] = {'protocolVersion':'2025-11-25','capabilities':{'tools':{}},'serverInfo':{'name':'local','version':'1'}}
    elif name == 'tools/list':
        params = {'type':'object','properties':{'n':{'type':'integer'}},'required':['n']}
        reply['result'] = {'tools':[
            {'name':'double','description':'twice','inputSchema':params},
            {'name':'complex','inputSchema':{'type':'object','oneOf':[]}},
        ]}
    elif name == 'tools/call':
        value = req['params']['arguments']['n'] * 2
        reply['result'] = {'content':[{'type':'text','text':str(value)}]}
    else: reply['error'] = {'code':-32601,'message':'Method not found'}
    print(json.dumps(reply), flush=True)
print('closed',file=sys.stderr)
`;

test('real stdio lifecycle pins reviewed schemas, rejects drift and drops unsupported tools', linux, async () => {
  const files = new Map([
    ['.mcp.json', Buffer.from('{"mcpServers":{"local":{"command":"python3","args":["./server.py"]}}}')],
    ['server.py', Buffer.from(stdio)],
  ]);
  const server = request(files, {}, 'local');
  const list = await executePlugin({ ...server, mcp: { action: 'list' } });
  assert.equal(list.exit_code, 0);
  assert.equal(list.stderr, 'closed\n');
  assert.deepEqual(list.mcp?.tools.map(t => t.name), ['double']);
  assert.deepEqual(list.mcp?.unsupported, ['complex']);
  const mcp = { action: 'call' as const, catalog_digest: list.mcp!.catalog_digest, name: 'double', arguments: { n: 21 } };
  const result = await executePlugin({ ...server, mcp });
  assert.equal(result.mcp?.text, '42');
  assert.equal(result.stderr, 'closed\n');
  await assert.rejects(executePlugin({ ...server, mcp: { ...mcp, catalog_digest: '0'.repeat(64) } }),
    { code: 'plugin_catalog_changed' });
  await assert.rejects(executePlugin({ ...server, mcp: { ...mcp, arguments: { n: 'wrong' } } }),
    { code: 'arguments_invalid' });
  await assert.rejects(executePlugin(program('print("malformed")', { stdio: true })),
    { code: 'plugin_tool_denied' });
  await assert.rejects(executePlugin({ ...program('print("malformed")', { stdio: true }), mcp: { action: 'list' } }),
    { code: 'plugin_stdio_invalid' });
});

test('a legacy stdio server may ignore server/discover before initialization', linux, async () => {
  const legacy = stdio.replace("if 'id' not in req: continue", "if 'id' not in req or name == 'server/discover': continue");
  const result = await executePlugin({ ...program(legacy, { stdio: true }), mcp: { action: 'list' } });
  assert.deepEqual(result.mcp?.tools.map(t => t.name), ['double']);
  assert.equal(result.stderr, 'closed\n');
});

test('execution receipts mask sensitive diagnostics, preserve artifacts and reject sensitive text results', linux, async () => {
  const message = 'Authorization: Bearer synthetic-example';
  const code = 'import sys; print("Author", end="", flush=True); print("ization: Bearer synthetic-example"); print("api_key=demo", file=sys.stderr)';
  const file = program(code + '; open("/output/data.txt","w").write("Authorization: Bearer synthetic-example")',
    { outputs: ['data.txt'] });
  const result = await executePlugin(file);
  assert.equal(result.exit_code, 0);
  assert.equal(result.outputs['data.txt'].toString(), message);
  assert.match(result.stdout, /已隐藏/u);
  assert.match(result.stderr, /已隐藏/u);
  assert.doesNotMatch(result.stdout + result.stderr, /synthetic-example|demo/u);
  await assert.rejects(executePlugin(program(code)), { code: 'plugin_sensitive_output', statusCode: 422 });
  // A downstream 16,384-character summary would end part-way through the key.
  await assert.rejects(executePlugin(program('print("x" * 16372 + " sk-12345678901234567890")')),
    { code: 'plugin_sensitive_output' });
  const failure = await executePlugin(program(code + '; sys.exit(4)'));
  assert.equal(failure.exit_code, 4);
  assert.doesNotMatch(failure.stdout + failure.stderr, /synthetic-example|demo/u);
  const normal = await executePlugin(program('print("token count: 4, author name: Reader")'));
  assert.equal(normal.stdout, 'token count: 4, author name: Reader\n');
});

test('MCP rejects credential-bearing catalogs, split text responses and hidden secrets before dispatch', linux, async () => {
  const secret = { code: 'plugin_sensitive_output', statusCode: 422 };
  const catalog = program(stdio.replace("'twice'", "'Authorization: Bearer synthetic-example'"), { stdio: true });
  await assert.rejects(executePlugin({ ...catalog, mcp: { action: 'list' } }), secret);
  const splitScript = stdio.replace("{'type':'text','text':str(value)}",
    "{'type':'text','text':'api_'},{'type':'text','text':'key=synthetic-example'}");
  const split = program(splitScript, { stdio: true });
  const list = await executePlugin({ ...split, mcp: { action: 'list' } });
  const call = { action: 'call' as const, name: 'double', arguments: { n: 21 }, catalog_digest: list.mcp!.catalog_digest };
  await assert.rejects(executePlugin({ ...split, mcp: call }), secret);
  const failed = program(splitScript.replace("{'content':[", "{'isError':True,'content':["), { stdio: true });
  const error = await executePlugin({ ...failed, mcp: call });
  assert.equal(error.mcp?.error, 'tool_error');
  assert.match(error.mcp?.text ?? '', /已隐藏/u);
  assert.doesNotMatch(error.mcp?.text ?? '', /synthetic-example/u);
  let checked = false;
  await assert.rejects(executePlugin({ ...split, authorize: async () => { checked = true; },
    mcp: { ...call, arguments: { n: 21, nested: { Authorization: 'hidden' } } } }), { code: 'arguments_invalid' });
  assert.equal(checked, false);
});

test('local transfer rejects malformed sizes, missing approval and extra data before launch, then closes fd 3', linux, async t => {
  const dir = await temporary(t);
  const launcher = fileURLToPath(new URL('../../server/platform/execution/runner.py', import.meta.url));
  const script = Buffer.from(`
import errno, os
try:
    os.fstat(3)
except OSError as error:
    assert error.errno == errno.EBADF
else:
    raise RuntimeError("transfer descriptor was inherited")
print("closed")
`);
  const size = (n: number) => {
    const data = Buffer.alloc(4);
    data.writeUInt32LE(n);
    return data;
  };
  async function launch(frame: Buffer, path = 'plugin/test.py') {
    const cwd = await mkdtemp(join(dir, 'launch-'));
    await writeFile(join(cwd, 'request.json'), JSON.stringify({
      paths: [path], runtime: 'python', entry: 'test.py', args: [], outputs: [],
      stdio: false, cli: [], timeout_ms: 3000, output_bytes: 4096, stream_bytes: 4096,
    }), { mode: 0o400, flag: 'wx' });
    const child = spawn('/usr/bin/python3', ['-I', '-B', '-S', launcher, process.execPath, '--local-feed', String(process.pid)],
      { cwd, env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'ignore', 'ignore', 'pipe'], signal: t.signal });
    const done = once(child, 'close');
    const input = child.stdio[3];
    assert.ok(input instanceof Writable);
    // An invalid path can cause the reader to close without taking any bytes.
    const errors: NodeJS.ErrnoException[] = [];
    input.on('error', error => errors.push(error));
    input.end(frame);
    assert.deepEqual(await done, [0, null]);
    assert.deepEqual((await readdir(cwd)).sort(), ['receipt.json', 'request.json', 'stream.err', 'stream.out']);
    const receipt = JSON.parse(await readFile(join(cwd, 'receipt.json'), 'utf8'));
    for (const error of errors) {
      assert.equal(receipt.error, 'sandbox_unavailable');
      assert.ok(error.code === 'ECONNRESET' || error.code === 'EPIPE');
    }
    const stdout = await readFile(join(cwd, 'stream.out'), 'utf8');
    assert.equal((await readFile(join(cwd, 'stream.err'))).length, 0);
    return { receipt, stdout };
  }
  const data = Buffer.concat([size(script.length), script]);
  const approved = Buffer.concat([data, Buffer.of(1)]);
  const denied = { receipt: { error: 'sandbox_unavailable' }, stdout: '' };
  for (const frame of [
    data.subarray(0, 3), size(16 * 1024 ** 2 + 1), data.subarray(0, -2), data,
    Buffer.concat([data, Buffer.of(0)]), Buffer.concat([approved, Buffer.of(1)]),
  ]) assert.deepEqual(await launch(frame), denied);
  assert.deepEqual(await launch(approved, 'plugin/../test.py'), denied);
  const success = await launch(approved);
  assert.equal(success.receipt.exit_code, 0);
  assert.equal(success.stdout, 'closed\n');
});

test('cancelling the final local transfer authorization leaves no staged files or live supervisor', linux, async t => {
  const dir = await temporary(t);
  const job = program('raise AssertionError("must not launch")', {}, { 'padding.dat': Buffer.alloc(1024 ** 2) });
  const [tool] = inspectExecution(job.files, job.model).tools;
  const sources = await prepare(job.files, new Map(), tool, async () => {});
  const controller = new AbortController();
  const revoked = new HttpError(409, 'plugin_not_enabled', 'revoked');
  let checks = 0;
  const check = async () => {
    if (++checks === 2) controller.abort(revoked);
  };
  await assert.rejects(run({ kind: 'bubblewrap' }, sources, tool, { signal: controller.signal, check }), revoked);
  assert.equal(checks, 2);
  assert.deepEqual(await readdir(dir), []);
});

test('early cancellation while a small package is still buffered cannot crash the worker', linux, async t => {
  const dir = await temporary(t);
  const job = program('raise AssertionError("must not launch")');
  const [tool] = inspectExecution(job.files, job.model).tools;
  const sources = await prepare(job.files, new Map(), tool, async () => {});
  // Schedule the abort from the authorization barrier, one event loop
  // turn later. The write finishes before Python reads this small package.
  for (let i = 0; i < 4; i++) {
    const controller = new AbortController();
    const revoked = new HttpError(403, 'access_changed', 'revoked');
    let checks = 0;
    const check = async () => {
      if (++checks === 2) setImmediate(() => controller.abort(revoked));
    };
    await assert.rejects(run({ kind: 'bubblewrap' }, sources, tool, { signal: controller.signal, check }), revoked);
    assert.equal(checks, 2);
    assert.deepEqual(await readdir(dir), []);
  }
});
