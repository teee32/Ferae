import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { HttpError } from '../../server/errors.js';
import test from 'node:test';
import { probePluginEnvironment, supportsLinuxTool, type ExecutionTool } from '../../server/platform/execution/index.js';
import { run } from '../../server/platform/execution/runner.js';
import type { Environment } from '../../server/workbench/environment.js';

// Protocol tests only. The separate platform-execution-oci.mjs suite exercises
// the real container, Python supervisor, broker and LinuxEnvironment adapter.
async function probe(receipt: unknown) {
  const id = randomUUID(), run_id = randomUUID();
  let dispatched: string | undefined;
  const adapter: Environment = {
    capabilities: async () => ({ id, connection: 'local', runtime: 'container', programs: ['python'] }),
    async submit(environment, spec) {
      assert.equal(environment, id);
      assert.notEqual(spec.id, run_id);
      assert.equal(spec.program, 'python');
      assert.ok(spec.inputs['runner.py'].length > 0);
      dispatched = spec.id;
    },
    async status() { return 'succeeded'; },
    async collect(environment, run) {
      assert.equal(environment, id);
      assert.equal(run, dispatched);
      return { 'receipt.json': Buffer.from(JSON.stringify(receipt)), 'stream.out': Buffer.alloc(0), 'stream.err': Buffer.alloc(0) };
    },
    async cancel() { assert.fail('no cancellation requested'); },
  };
  const result = await probePluginEnvironment({ kind: 'linux', id, run_id, adapter, requireMode: 'container', collectOnly: true });
  assert.ok(dispatched, 'a probe must perform fresh isolation, even during result recovery');
  return result;
}

test('an OCI isolation failure exposes only predefined causes and no programs', async () => {
  const denied = await probe({ error: 'sandbox_unavailable', reason: 'namespace' });
  assert.equal(denied.available, false);
  assert.deepEqual(denied.programs, []);
  assert.match(denied.reason ?? '', /命名空间/u);
  const hidden = await probe({ error: 'sandbox_unavailable', reason: 'host diagnostic /private/path' });
  assert.equal(hidden.available, false);
  assert.doesNotMatch(hidden.reason ?? '', /private|diagnostic/u);
});

test('advertising remote modes requires an explicit broker socket, whose path stays private', async t => {
  const before = process.env;
  process.env = { ...before, PLUGINS_ENABLED: 'true', FERAE_PLUGIN_REMOTE_MODES: 'workspace,container,vm' };
  delete process.env.FERAE_PLUGIN_SANDBOX;
  delete process.env.FERAE_EXECUTION_SOCKET;
  t.after(() => { process.env = before; });
  const { executionCapabilities } = await import('../../server/platform/environments.js');
  for (const socket of [undefined, '   ']) {
    if (socket) process.env.FERAE_EXECUTION_SOCKET = socket;
    const status = await executionCapabilities();
    assert.equal(status.l2, false);
    assert.deepEqual(status.environments, []);
  }
  process.env.FERAE_EXECUTION_SOCKET = '/nonexistent/private-execution.sock';
  // A standalone checkout may not have the optional execution module.
  const configured = await executionCapabilities();
  const integrated = existsSync(new URL('../../server/execution/reading.ts', import.meta.url));
  assert.deepEqual(configured.environments, integrated ? ['workspace', 'container', 'vm'] : []);
  assert.doesNotMatch(JSON.stringify(configured), /private-execution/u);
});

test('a remote receipt cannot invent host capabilities or claim success alongside an error', async () => {
  const success = { exit_code: 0, programs: ['python3', 'prlimit', 'node', 'wc'] };
  assert.deepEqual((await probe(success)).programs, ['python']);
  for (const receipt of [
    { ...success, error: 'other' },
    { ...success, error: '' },
    { ...success, programs: ['python3', 'python3'] },
    { ...success, programs: ['python3', '/private/path'] },
    { ...success, programs: ['node', 0] },
  ]) {
    const result = await probe(receipt);
    assert.equal(result.available, false);
    assert.deepEqual(result.programs, []);
  }
});

test('a Linux supervisor cannot grant runtimes omitted by the program registry', async () => {
  const id = randomUUID();
  const denied = async () => assert.fail('unsupported programs never reach the execution service');
  const adapter: Environment = {
    capabilities: async () => ({ id, connection: 'local', runtime: 'workspace', programs: ['python'] }),
    submit: denied, status: denied, cancel: denied, collect: denied,
  };
  const guard = { signal: new AbortController().signal, check: async () => {} };
  for (const runtime of ['python', 'node', 'sh', 'cli'] as const) {
    const tool: ExecutionTool = { runtime, name: 'test', stdio: false, entry: 'wc',
      args: [], inputs: [], outputs: [], dependencies: [], timeout_ms: 1000 };
    assert.equal(supportsLinuxTool(tool), runtime === 'node' || runtime === 'python');
    assert.equal(supportsLinuxTool({ ...tool, stdio: true }), false);
    if (runtime === 'python') continue;
    for (const collectOnly of [false, true]) {
      const environment = { kind: 'linux', adapter, id, requireMode: 'workspace', run_id: randomUUID(), collectOnly } as const;
      await assert.rejects(run(environment, {}, tool, guard),
        { code: runtime === 'node' ? 'plugin_runner_unavailable' : 'plugin_tool_denied' });
    }
  }
});

const python: ExecutionTool = { runtime: 'python', name: 'test', stdio: false, entry: 'test.py',
  args: [], inputs: [], outputs: [], dependencies: [], timeout_ms: 1000 };

test('an unreachable Linux broker before submission is distinct from a lost receipt', async () => {
  const id = randomUUID(), run_id = randomUUID();
  const guard = { signal: new AbortController().signal, check: async () => {} };
  const unexpected = async () => assert.fail('no operation is authorized before the capability check');
  for (const failure of [
    new HttpError(503, 'EXECUTION_DISABLED', 'private broker path'),
    new HttpError(502, 'EXECUTION_UNAVAILABLE', 'private broker path'),
    new Error('private broker path'),
  ]) {
    const adapter: Environment = {
      capabilities: async () => { throw failure; },
      submit: unexpected, status: unexpected, collect: unexpected, cancel: unexpected,
    };
    const env = { kind: 'linux', adapter, id, run_id, requireMode: 'workspace' } as const;
    for (const collectOnly of [false, true]) {
      await assert.rejects(run({ ...env, collectOnly }, {}, python, guard), error => {
        assert.ok(error instanceof HttpError);
        assert.equal(error.code, collectOnly ? 'plugin_execution_unknown' : 'plugin_runner_unavailable');
        assert.doesNotMatch(error.message, /private/u);
        return true;
      });
    }
    adapter.capabilities = async () => { throw new HttpError(403, 'access_changed', 'private broker path'); };
    await assert.rejects(run({ ...env, collectOnly: true }, {}, python, guard), { statusCode: 403 });
    adapter.capabilities = async () => ({ id, runtime: 'workspace', connection: 'ssh', programs: ['python'] });
    adapter.submit = async () => { throw failure; };
    await assert.rejects(run(env, {}, python, guard), { code: 'plugin_execution_unknown' });
  }
});

test('an independent Linux adapter reports explicit grant loss at every stage without leaking broker diagnostics', async () => {
  const id = randomUUID();
  const guard = { signal: new AbortController().signal, check: async () => {} };
  for (const stage of ['capabilities', 'submit', 'status', 'collect']) {
    const check = (where: string) => {
      if (where === stage) {
        throw Object.assign(new Error('private broker details'), { statusCode: 403, code: 'access_changed' });
      }
    };
    const adapter: Environment = {
      async capabilities() {
        check('capabilities');
        return { id, connection: 'ssh', runtime: 'workspace', programs: ['python'] };
      },
      async submit() { check('submit'); },
      async status() { check('status'); return 'succeeded'; },
      async collect() { check('collect'); assert.fail('denied dispatch cannot collect'); },
      async cancel() {},
    };
    const env = { kind: 'linux', adapter, id, requireMode: 'workspace', run_id: randomUUID() } as const;
    await assert.rejects(run(env, {}, python, guard), error => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.statusCode, 403);
      assert.equal(error.code, 'access_changed');
      assert.doesNotMatch(error.message, /private/u);
      return true;
    });
  }
});

test('revocation queued at the authorization boundary fences both Linux dispatch and collection', async () => {
  const id = randomUUID();
  for (const collectOnly of [false, true]) {
    const calls: string[] = [];
    const adapter: Environment = {
      capabilities: async () => ({ id, connection: 'ssh', runtime: 'workspace', programs: ['python'] }),
      async submit() { calls.push('submit'); },
      async status() { return 'succeeded'; },
      async collect() { calls.push('collect'); return {}; },
      async cancel() {},
    };
    const controller = new AbortController();
    const revoked = new Error('access revoked');
    const guard = { signal: controller.signal, check: async () => { queueMicrotask(() => controller.abort(revoked)); } };
    const env = { kind: 'linux', adapter, id, requireMode: 'workspace', run_id: randomUUID(), collectOnly } as const;
    await assert.rejects(run(env, {}, python, guard), revoked);
    assert.deepEqual(calls, []);
  }
});

test('a late Linux dispatch acknowledgment is cancelled only on revocation, never on lease transfer', async () => {
  for (const code of ['agent_worker_stopping', 'lease_lost', 'plugin_not_enabled']) {
    const id = randomUUID(), run_id = randomUUID();
    const cancelled: string[] = [];
    let started!: () => void, acknowledge!: () => void;
    const dispatch = new Promise<void>(resolve => { started = resolve; });
    const receipt = new Promise<void>(resolve => { acknowledge = resolve; });
    const adapter: Environment = {
      capabilities: async () => ({ id, connection: 'ssh', runtime: 'workspace', programs: ['python'] }),
      async submit() { started(); await receipt; },
      async status() { assert.fail('late responses must not start polling'); },
      async collect() { assert.fail('aborted lease must not collect'); },
      async cancel(environment, run) {
        assert.equal(environment, id);
        cancelled.push(run);
      },
    };
    const controller = new AbortController();
    const error = new HttpError(409, code, 'stop');
    const operation = run({ kind: 'linux', adapter, id, requireMode: 'workspace', run_id }, {}, python,
      { signal: controller.signal, check: async () => {} });
    await dispatch;
    controller.abort(error);
    await assert.rejects(operation, error);
    acknowledge();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(cancelled, code === 'plugin_not_enabled' ? [run_id, run_id] : []);
  }
});

test('Linux result recovery never re-submits or leaks transport errors and checks the full text result', async () => {
  const id = randomUUID(), run_id = randomUUID();
  const adapter: Environment = {
    capabilities: async () => ({ id, connection: 'ssh', runtime: 'workspace', programs: ['python'] }),
    async submit() { assert.fail('no submission during recovery'); },
    async status() { assert.fail('recovery is collect-only'); },
    async collect() { throw new Error('private transport diagnostics'); },
    async cancel() { assert.fail('no cancellation during recovery'); },
  };
  const recover = () => run({ kind: 'linux', adapter, id, requireMode: 'workspace', run_id, collectOnly: true },
    {}, python, { signal: new AbortController().signal, check: async () => {} });
  await assert.rejects(recover(), { code: 'plugin_execution_unknown', statusCode: 502 });
  adapter.collect = async () => ({
    'receipt.json': Buffer.from(JSON.stringify({ exit_code: 0, programs: ['python3', 'prlimit'] })),
    'stream.out': Buffer.from('Authorization: Bearer synthetic-example'), 'stream.err': Buffer.alloc(0),
  });
  await assert.rejects(recover(), { code: 'plugin_sensitive_output', statusCode: 422 });
});
