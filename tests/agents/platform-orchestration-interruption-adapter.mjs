// A private transport for just the isolated test process and its disposable
// worker. The real API, program authorization, packaging and publication
// run unchanged. No command or package code is executed by this fixture.
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

export function registerReceiptFixture() {
  requireDisposableDatabase();
  assert.equal(process.env.NODE_ENV, 'test');
  assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
  assert.ok(['./platform-orchestration-interruption.test.ts', './platform-orchestration-interruption-worker.ts']
    .some(name => new URL(name, import.meta.url).href === pathToFileURL(process.argv[1]).href));
  // This process supplies a loopback HTTP adapter instead of the execution broker.
  // Keep the explicit transport opt-in and never inherit a real host socket.
  process.env.FERAE_EXECUTION_SOCKET = '/nonexistent/receipt-fixture-' + process.pid + '.sock';
  register(import.meta.url);
}

// Only intercept the optional execution imports of these two private callers.
// Do not replace the Linux execution service in the app or any other test.
const environmentCaller = new URL('../../server/platform/environments.ts', import.meta.url).href;
const cancelCaller = new URL('../../server/platform/programs.ts', import.meta.url).href;
export function resolve(specifier, context, next) {
  // With the Linux service present tsx resolves an existing .js alias to .ts before this
  // hook. In a standalone checkout we see the original optional import.
  if ((context.parentURL === environmentCaller && ['../execution/reading.js', '../execution/reading.ts'].includes(specifier))
    || (context.parentURL === cancelCaller && ['../execution/client.js', '../execution/client.ts'].includes(specifier))) {
    return { url: import.meta.url, shortCircuit: true };
  }
  return next(specifier, context);
}

async function rpc(environment, run, method, body) {
  const origin = process.env.FERAE_TEST_RECEIPT_ORIGIN;
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const res = await fetch(origin + '/' + environment + '/' + run + '/' + method, {
    method: 'POST', redirect: 'error', body: JSON.stringify(body ?? {}),
  });
  if (!res.ok) throw new Error('fixture transport interrupted');
  return res.json();
}

export function readingEnvironment() {
  return {
    async capabilities(id) { return { id, runtime: 'workspace', connection: 'local', programs: ['python'] }; },
    submit(env, spec) {
      const inputs = Object.fromEntries(Object.entries(spec.inputs).map(([key, bytes]) => [key, Buffer.from(bytes).toString('base64')]));
      return rpc(env, spec.id, 'submit', { ...spec, inputs });
    },
    status: (env, id) => rpc(env, id, 'status'),
    async collect(env, id) {
      const files = await rpc(env, id, 'collect');
      return Object.fromEntries(Object.entries(files).map(([key, bytes]) => [key, Buffer.from(bytes)]));
    },
    cancel: (env, id) => rpc(env, id, 'cancel'),
  };
}

// The host's durable cancellation outbox is deliberately separate from
// a best-effort abort on the transport that initiated the operation.
export function execute(binding) {
  assert.equal(binding.agent, true);
  assert.equal(binding.op, 'cancel');
  return rpc(binding.id, binding.task, 'outbox');
}
