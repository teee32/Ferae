// Offline fixture for pinned llama.cpp and GGUF releases. Keep these outside
// the default suite. Never download executable artifacts during an API test.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const release = {
  bytes: 24832069,
  sha256: '3d9ca1807d3fa5f7d420995741bc728dc02cea6288ea0df34356f177b7e7ba2c',
};
const weights = [
  {
    model: 'smollm2-135m-instruct-q8', parameters: 134515008, bytes: 144811360,
    sha256: '5a1395716f7913741cc51d98581b9b1228d80987a9f7d3664106742eb06bba83',
    file: process.env.FERAE_TEST_LLAMA_GGUF, port: Number(process.env.FERAE_TEST_LLAMA_PORT || 38721),
  },
  {
    model: 'smollm2-360m-instruct-q4-k-m', parameters: 361821120, bytes: 270590880,
    sha256: '2fa3f013dcdd7b99f9b237717fa0b12d75bbb89984cc1274be1471a465bac9c2',
    file: process.env.FERAE_TEST_LLAMA_GGUF_2, port: Number(process.env.FERAE_TEST_LLAMA_PORT_2 || 38723),
  },
];

const qwen = {
  model: 'qwen2.5-0.5b-instruct-q4-k-m', parameters: 630167424, bytes: 491400032,
  sha256: '74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db',
  file: process.env.FERAE_TEST_QWEN_GGUF, port: Number(process.env.FERAE_TEST_QWEN_PORT || 38724),
};

const qwen15 = {
  model: 'qwen2.5-1.5b-instruct-q4-k-m', parameters: 1777088000, bytes: 1117320736,
  sha256: '6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e',
  file: process.env.FERAE_TEST_QWEN_15_GGUF, port: Number(process.env.FERAE_TEST_QWEN_PORT || 38724),
};

async function stageVerified(source, target, expected) {
  assert.ok(source, 'Supply the llama.cpp release and GGUF paths documented in docs/agent-platform-local-model.md');
  const stat = await lstat(source);
  assert.ok(stat.isFile() && stat.size === expected.bytes, 'Unrecognized archive or weights');
  if (expected === qwen || expected === qwen15) {
    // Keep a single copy on disk. Only link a private, read-only
    // weight owned by this account, then verify the staged inode and bytes.
    assert.ok(stat.uid === process.getuid() && (stat.mode & 0o777) === 0o400, 'Use a private chmod 0400 Qwen file');
    await link(source, target);
    const staged = await lstat(target);
    assert.ok(staged.isFile() && staged.dev === stat.dev && staged.ino === stat.ino && staged.mode === stat.mode);
  } else {
    await copyFile(source, target);
  }
  const sha = createHash('sha256');
  for await (const part of createReadStream(target)) sha.update(part);
  assert.equal(sha.digest('hex'), expected.sha256, 'Unrecognized archive or weights');
}

// Each listener and each private socket uses a different one-time credential.
// Observe only synthetic test bodies, never cookies or authorization headers.
// Do not pause, synchronize, or alter either request to manufacture overlap.
function relay(socketPath, token, socketKey, calls) {
  const paths = new Set(['GET /health', 'GET /metrics', 'GET /v1/models', 'POST /v1/chat/completions']);
  const expected = Buffer.from('Bearer ' + token);
  return createServer((req, res) => {
    const actual = Buffer.from(req.headers.authorization || '');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return res.writeHead(401).end();
    if (!paths.has(req.method + ' ' + req.url)) return res.writeHead(404).end();
    const call = req.method === 'POST' && { start: performance.now(), request: [], response: [] };
    if (call) {
      calls.push(call);
      req.on('data', chunk => call.request.push(chunk));
    }
    const upstream = httpRequest({
      socketPath, method: req.method, path: req.url,
      headers: { host: 'localhost', 'content-type': 'application/json', connection: 'close',
        authorization: 'Bearer ' + socketKey,
        ...(req.headers['content-length'] ? { 'content-length': req.headers['content-length'] } : {}) },
    }, reply => {
      res.writeHead(reply.statusCode, { 'content-type': reply.headers['content-type'] || 'application/json' });
      if (call) {
        reply.on('data', chunk => call.response.push(chunk));
        reply.once('end', () => { call.end = performance.now(); });
      }
      reply.on('error', () => res.destroy());
      reply.pipe(res);
    });
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(503);
      res.end();
    });
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
}

async function rejectAnonymous(socketPath, origin, model) {
  // Probe the native socket before sending a well-formed request to its relay.
  const req = httpRequest({ socketPath, method: 'POST', path: '/v1/chat/completions',
    headers: { host: 'localhost', 'content-type': 'application/json', connection: 'close' },
    signal: AbortSignal.timeout(5000) });
  const response = once(req, 'response');
  req.end('{}');
  const [reply] = await response;
  reply.resume();
  assert.equal(reply.statusCode, 401, 'Native model socket must require its own key');
  const denied = await fetch(origin + '/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'test' }], max_tokens: 1 }),
    redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  await denied.body?.cancel();
  assert.equal(denied.status, 401);
}

const environment = dir => ({
  PATH: '/usr/bin:/bin', HOME: dir, TMPDIR: dir, LANG: 'C.UTF-8', OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1',
});

async function localServer(cleanup, root, spec, writing = false) {
  const { model, parameters, port } = spec;
  const origin = 'http://127.0.0.1:' + port;
  const dir = join(root, String(port));
  await mkdir(dir, { mode: 0o700 });
  const token = randomBytes(32).toString('hex');
  const socketKey = randomBytes(32).toString('hex');
  const socketPath = join(dir, 'model.sock');
  const calls = [];
  const bridge = relay(socketPath, token, socketKey, calls);
  let server;
  const stop = () => {
    if (server?.pid && server.exitCode === null && server.signalCode === null) server.kill('SIGTERM');
  };
  cleanup.defer(async () => {
    if (bridge.listening) {
      const closed = once(bridge, 'close');
      bridge.close();
      bridge.closeAllConnections();
      await closed;
    }
    if (server?.pid && server.exitCode === null && server.signalCode === null) {
      const stopped = once(server, 'exit');
      const force = setTimeout(() => server.kill('SIGKILL'), 5000);
      stop();
      try { await stopped; } finally { clearTimeout(force); }
    }
    process.off('exit', stop);
  });
  await stageVerified(spec.file, join(dir, 'model.gguf'), spec);
  await writeFile(join(dir, 'model.key'), socketKey + '\n', { mode: 0o600, flag: 'wx' });
  bridge.listen(port, '127.0.0.1');
  await once(bridge, 'listening');
  const runtime = join(root, 'llama-b13726');
  server = spawn(join(runtime, 'llama-server'), [
    '-m', 'model.gguf', '--alias', model, '--host', 'model.sock', '--api-key-file', 'model.key',
    '--threads', '1', '--threads-batch', '1', '--threads-http', '1', '--parallel', '1',
    '--poll', '0', '--poll-batch', '0', '--offline', '--no-ui', '--no-ui-mcp-proxy',
    '--cors-origins', 'localhost', '--metrics', '--gpu-layers', '0',
    '--ctx-size', '2048', '--no-cache-prompt', '--cache-ram', '0', '--seed', '41',
    ...(writing ? ['--temp', '0.7', '--top-p', '0.8', '--repeat-penalty', '1.1'] : ['--temp', '0']),
  ], { cwd: dir, env: { ...environment(dir), LD_LIBRARY_PATH: runtime }, stdio: 'ignore' });
  await once(server, 'spawn');
  process.once('exit', stop);
  const headers = { authorization: 'Bearer ' + token };
  const get = path => fetch(origin + path, { headers, redirect: 'error', signal: AbortSignal.timeout(5000) });
  const deadline = Date.now() + 30_000;
  for (;;) {
    assert.equal(server.exitCode, null, 'llama-server exited during startup');
    assert.equal(server.signalCode, null, 'llama-server terminated during startup');
    const health = await get('/health').catch(() => undefined);
    if (health?.ok && (await health.json()).status === 'ok') break;
    if (health && !health.ok) await health.body?.cancel();
    assert.ok(Date.now() < deadline, 'llama-server did not become healthy');
    await delay(200);
  }
  await rm(join(dir, 'model.key'));
  assert.ok((await lstat(socketPath)).isSocket());
  await rejectAnonymous(socketPath, origin, model);
  const models = await get('/v1/models');
  assert.ok(models.ok);
  const { data } = await models.json();
  assert.equal(data.length, 1);
  assert.equal(data[0].id, model);
  assert.equal(data[0].meta.n_params, parameters);
  async function counters() {
    const response = await get('/metrics');
    assert.ok(response.ok);
    const metrics = await response.text();
    const count = name => {
      const match = metrics.match(new RegExp('^llamacpp:' + name + ' ([0-9]+)$', 'm'));
      assert.ok(match, 'Missing inference metric ' + name);
      return Number(match[1]);
    };
    return { prompt: count('prompt_tokens_total'), generated: count('tokens_predicted_total') };
  }
  return { origin, token, counters, calls, model, parameters, sha256: spec.sha256 };
}

export function localModels(t, parallel) {
  return startServers(t, weights.slice(0, parallel ? 2 : 1));
}

export async function plannerModel(t, { writing = false } = {}) {
  assert.ok(!qwen15.file || !qwen.file, 'Select one set of planner weights');
  const [server] = await startServers(t, [qwen15.file ? qwen15 : qwen], writing);
  return server;
}

export async function toolModel(t) {
  const [server] = await startServers(t, [qwen]);
  return server;
}

async function startServers(t, specs, writing = false) {
  assert.equal(process.platform, 'linux');
  assert.equal(process.arch, 'x64');
  for (const { port, file } of specs) {
    assert.ok(file && Number.isInteger(port) && port >= 1024 && port <= 65535, 'Invalid model file or port');
  }
  assert.equal(new Set(specs.map(s => s.port)).size, specs.length, 'Separate model ports required');
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const root = await mkdtemp(join(tmpdir(), 'ferae-llama-'));
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  await stageVerified(process.env.FERAE_TEST_LLAMA_TAR, join(root, 'llama.tar.gz'), release);
  await promisify(execFile)('tar', ['--no-same-owner', '--no-same-permissions', '-xzf', 'llama.tar.gz'],
    { cwd: root, env: environment(root) });
  await rm(join(root, 'llama.tar.gz'));
  const servers = [];
  for (const spec of specs) servers.push(await localServer(cleanup, root, spec, writing));
  if (servers.length === 2) {
    for (const [i, server] of servers.entries()) {
      const reply = await fetch(server.origin + '/metrics', { redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { authorization: 'Bearer ' + servers[1 - i].token } });
      await reply.body?.cancel();
      assert.equal(reply.status, 401, 'The other provider key must not grant access');
    }
  }
  return servers;
}
