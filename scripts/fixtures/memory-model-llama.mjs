import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const build = 'llama-b13726';
const checksums = {
  'llama-b13726/llama-server': '67f633e359f8ccd2dd7463cd32d3d59b5094e2541aeb901002aa358f1930c41c',
  'qwen05.gguf': '74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db',
  'qwen15.gguf': '6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e',
  'nomic.gguf': 'd4e388894e09cf3816e8b0896d81d265b55e7a9fff9ab03fe8bf4ef5e11295ac',
};
// Runtime /v1/models meta.n_params for these GGUFs, including output tensors.
const chat = { file: 'qwen05.gguf', model: 'qwen2.5-0.5b-instruct-q4-k-m', params: 630167424 };
const larger = { file: 'qwen15.gguf', model: 'qwen2.5-1.5b-instruct-q4-k-m', params: 1777088000 };
const embedding = { file: 'nomic.gguf', model: 'nomic-embed-text-v1.5', params: 136727040, embedding: true };

async function loopbackPort() {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

async function launch(directory, cleanup, { file, model, params, embedding }) {
  const port = await loopbackPort();
  const origin = 'http://127.0.0.1:' + port;
  const ctx = embedding ? 2048 : 4096;
  const bin = join(directory, build);
  const child = spawn(join(bin, 'llama-server'), [
    '-m', join(directory, file),
    '--alias', model, '--host', '127.0.0.1', '--port', String(port),
    '--threads', '1', '--threads-batch', '1', '--threads-http', '1', '--parallel', '1',
    '--offline', '--no-ui', '--no-ui-mcp-proxy', '--cors-origins', 'localhost',
    '--poll', '0', '--poll-batch', '0', '--gpu-layers', '0', '--metrics',
    '--ctx-size', String(ctx), '--no-cache-prompt', '--cache-ram', '0',
    ...(embedding ? ['--embedding', '--pooling', 'mean'] : ['--seed', '41', '--temp', '0']),
  ], { stdio: 'ignore', cwd: process.env.TMPDIR, env: {
    PATH: '/usr/bin:/bin', HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
    OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1', LD_LIBRARY_PATH: bin,
  } });
  const terminate = () => child.kill('SIGKILL');
  process.prependOnceListener('exit', terminate);
  const stopped = new Promise(resolve => child.once('close', resolve));
  cleanup.defer(async () => {
    child.kill('SIGTERM');
    const timeout = setTimeout(terminate, 5_000);
    await stopped;
    clearTimeout(timeout);
    process.off('exit', terminate);
  });
  await once(child, 'spawn');
  const local = path => fetch(origin + path, { redirect: 'error', signal: AbortSignal.timeout(3_000) });
  const deadline = Date.now() + 60_000;
  for (;;) {
    assert.ok(child.exitCode === null && child.signalCode === null && Date.now() < deadline);
    const ready = await local('/health').catch(() => undefined);
    await ready?.body?.cancel();
    if (ready?.ok) break;
    await delay(200);
  }
  const { data: [profile] } = await (await local('/v1/models')).json();
  assert.equal(profile.id, model);
  assert.equal(profile.meta.n_params, params);
  assert.equal(profile.meta.n_ctx, ctx);
  async function counters() {
    const metrics = await (await local('/metrics')).text();
    const count = name => Number(metrics.match(new RegExp('^llamacpp:' + name + ' (.+)$', 'mu'))?.[1]);
    return { prompt: count('prompt_tokens_total'), generated: count('tokens_predicted_total') };
  }
  assert.deepEqual(await counters(), { prompt: 0, generated: 0 });
  return { origin, model, ctx, counters, path: embedding ? '/v1/embeddings' : '/v1/chat/completions' };
}

// Observe only model request and response bodies. Keep neither headers nor
// request objects. The provider client still sends its ordinary HTTP request.
function observe(cleanup, endpoints) {
  const origins = new Set(endpoints.map(endpoint => endpoint.origin));
  const calls = [];
  const pending = new WeakMap();
  function watch(direction, listener) {
    const event = channel('undici:request:bodyChunk' + direction);
    event.subscribe(listener);
    cleanup.defer(() => event.unsubscribe(listener));
  }
  watch('Sent', ({ request, chunk }) => {
    if (request.method !== 'POST' || !origins.has(request.origin)) return;
    if (!pending.has(request)) {
      const call = { origin: request.origin, path: request.path, input: [], output: [] };
      pending.set(request, call);
      calls.push(call);
    }
    pending.get(request).input.push(Buffer.from(chunk));
  });
  watch('Received', ({ request, chunk }) => pending.get(request)?.output.push(Buffer.from(chunk)));
  return {
    count: () => calls.length,
    take(endpoint) {
      assert.equal(calls.length, 1);
      const call = calls.shift();
      assert.equal(call.origin, endpoint.origin);
      assert.equal(call.path, endpoint.path);
      const input = JSON.parse(Buffer.concat(call.input));
      const output = JSON.parse(Buffer.concat(call.output));
      assert.equal(input.model, endpoint.model);
      assert.ok(output.usage.prompt_tokens > 0);
      return { input, output };
    },
  };
}

// Each study verifies and loads exactly its own artifacts. The embedding
// study remains independent of the optional second chat model.
async function start(directory, cleanup, models) {
  const names = [join(build, 'llama-server'), ...Object.values(models).map(spec => spec.file)];
  const files = Object.fromEntries(names.map(name => [name, checksums[name]]));
  for (const [name, digest] of Object.entries(files)) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(join(directory, name))) hash.update(chunk);
    assert.equal(hash.digest('hex'), digest);
  }
  const endpoints = {};
  for (const [name, spec] of Object.entries(models)) endpoints[name] = await launch(directory, cleanup, spec);
  return { files, ...endpoints, wire: observe(cleanup, Object.values(endpoints)) };
}

export const startModels = (directory, cleanup) => start(directory, cleanup, { chat, embedding });
export const startChatPair = (directory, cleanup) => start(directory, cleanup, { small: chat, large: larger });
export const startLargeChat = (directory, cleanup) => start(directory, cleanup, { large: larger });
