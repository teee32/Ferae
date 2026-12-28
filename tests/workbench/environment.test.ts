import test from 'node:test';
import assert from 'node:assert/strict';
import { LocalEnvironment, execute, type Environment } from '../../server/workbench/environment.js';
import { environmentContract } from './environment-contract.js';

test('environment contract: capability, replay, conflict, bytes and cancellation', () =>
  environmentContract(new LocalEnvironment(), 'local'));
test('ordinary workspace rejects unknown programs, host IDs and traversal', async () => {
  const host = new LocalEnvironment();
  await assert.rejects(host.capabilities('other'));
  for (const [program, outputs] of [
    ['node', ['../out']],
    ['bash', []],
  ] as const) {
    await assert.rejects(
      host.submit('local', { id: 'bad', program, args: [], inputs: {}, outputs: [...outputs] }),
    );
  }
});

test(
  'cancel reaches the broker while polling is blocked, and late success cannot collect',
  { timeout: 3000 },
  async () => {
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<'succeeded'>();
    const calls: string[] = [];
    const pending = execute(
      {
        async capabilities() {
          throw Error('unused');
        },
        async submit() {
          calls.push('submit');
        },
        async status() {
          started.resolve();
          return unblock.promise;
        },
        async cancel(env, id) {
          calls.push('cancel ' + env + ' ' + id);
        },
        async collect() {
          calls.push('collect');
          return {};
        },
      } satisfies Environment,
      'lab',
      { id: 'example', program: 'node', args: [], inputs: {}, outputs: [] },
      controller.signal,
    );
    await started.promise;
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    unblock.resolve('succeeded');
    await unblock.promise;
    assert.deepEqual(calls, ['submit', 'cancel lab example']);
  },
);

test('cancel before the submit receipt also fences a late registration', { timeout: 3000 }, async () => {
  const controller = new AbortController();
  const receipt = Promise.withResolvers<void>();
  const retried = Promise.withResolvers<void>();
  const calls: string[] = [];
  let registered = false;
  const pending = execute(
    {
      async capabilities() {
        throw Error('unused');
      },
      async submit() {
        calls.push('submit');
        await receipt.promise;
        registered = true;
      },
      async status() {
        calls.push('status');
        return 'succeeded';
      },
      async cancel(env, id) {
        calls.push('cancel ' + env + ' ' + id);
        if (!registered) throw Error('not registered yet');
        retried.resolve();
      },
      async collect() {
        calls.push('collect');
        return {};
      },
    } satisfies Environment,
    'lab',
    { id: 'deferred', program: 'node', args: [], inputs: {}, outputs: [] },
    controller.signal,
  );
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(calls, ['submit', 'cancel lab deferred']);
  receipt.resolve();
  await retried.promise;
  assert.deepEqual(calls, ['submit', 'cancel lab deferred', 'cancel lab deferred']);
});

test('a rejected submission must not cancel a different job with the same ID', async () => {
  const calls: string[] = [];
  const host: Environment = {
    async capabilities() {
      throw Error('unused');
    },
    async submit() {
      throw Error('run_conflict');
    },
    async status() {
      throw Error('unused');
    },
    async cancel() {
      calls.push('cancel');
    },
    async collect() {
      throw Error('unused');
    },
  };
  for (const abort of [false, true]) {
    const controller = new AbortController();
    const pending = execute(
      host,
      'lab',
      { id: 'other', program: 'node', args: [], inputs: {}, outputs: [] },
      controller.signal,
    );
    if (abort) controller.abort();
    await assert.rejects(pending, /run_conflict/);
  }
  assert.deepEqual(calls, []);
});

test('cancellation during submit stops the local run without a submission event', { timeout: 5000 }, async () => {
  const host = new LocalEnvironment();
  const controller = new AbortController();
  const cancelled = Promise.withResolvers<void>();
  const cancel = host.cancel.bind(host);
  host.cancel = async (environment, id) => {
    // The first cancel can precede the local registration. Resolve only
    // after the real host has accepted a cancellation for this run.
    await cancel(environment, id);
    cancelled.resolve();
  };
  let announced = false;
  const result = execute(
    host,
    'local',
    { id: 'pending', program: 'node', args: ['-e', 'setInterval(() => {}, 5000)'], inputs: {}, outputs: [] },
    controller.signal,
    () => { announced = true; },
  );
  controller.abort();
  await assert.rejects(result, { name: 'AbortError' });
  await cancelled.promise;
  assert.equal(announced, false);
  assert.equal(await host.status('local', 'pending'), 'cancelled');
});
