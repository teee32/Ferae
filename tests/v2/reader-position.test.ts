import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../../sdk/client/src/api.js';
import { PositionController, type PositionState } from '../../sdk/client/src/protocol/reader/reading-position.js';
import type { ReadingPosition } from '../../sdk/client/src/protocol/reader/types.js';

const place = (progress: number, revision_id = 'revision') => ({
  progress, revision_id, locator: { type: 'markdown', revision_id, start_line: 1 + 100 * progress },
});
const snapshot = (version: number, ...ids: string[]): ReadingPosition => ({
  ...place(0.6), version,
  conflicts: ids.map(id => ({ ...place(0.5), id, created_at: '', base_version: version - 1 })),
});
const conflict = new ApiError(409, 'VERSION_CONFLICT', 'conflict');

function setup(preview = false, history = true) {
  const calls: { request: RequestInit; response: ReturnType<typeof Promise.withResolvers<ReadingPosition>> }[] = [];
  const states: PositionState[] = [];
  const errors: string[] = [];
  const timers = new Set<() => void>();
  const queue = new PositionController({
    preview, history,
    request: (request = {}) => {
      const response = Promise.withResolvers<ReadingPosition>();
      calls.push({ request, response });
      return response.promise;
    },
    schedule: (run, delay) => {
      assert.equal(delay, 700);
      timers.add(run);
      return () => { timers.delete(run); };
    },
  });
  const disconnect = queue.connect(state => states.push(state), message => errors.push(message));
  const body = (index: number) => JSON.parse(String(calls[index]!.request.body));
  return { queue, calls, states, errors, timers, body, disconnect };
}

test('preview never schedules or writes, even when explicitly flushed and closed', async () => {
  const { queue, calls, timers, disconnect } = setup(true);
  queue.enqueue(place(0.8));
  assert.equal(await queue.flush(), true);
  disconnect();
  assert.equal(calls.length + timers.size, 0);
});

test('debounce keeps the last gesture and a shared flush drains backward movement during a write', async () => {
  const { queue, calls, timers, body } = setup();
  queue.restore(snapshot(4));
  queue.enqueue(place(0.9));
  queue.enqueue(place(0.7));
  assert.equal(timers.size, 1);
  [...timers][0]!();
  const saving = queue.flush();
  queue.enqueue(place(0.4));
  queue.enqueue(place(0.2));
  assert.equal(queue.flush(), saving);
  assert.equal(calls.length, 1);
  assert.equal(body(0).progress, 0.7);
  assert.equal(body(0).version, 4);
  assert.equal(calls[0]!.request.keepalive, true);
  calls[0]!.response.resolve(snapshot(5));
  await Promise.resolve();
  assert.equal(body(1).progress, 0.2);
  assert.equal(body(1).version, 5);
  assert.notEqual(body(0).operation_id, body(1).operation_id);
  calls[1]!.response.resolve(snapshot(6));
  assert.equal(await saving, true);
  assert.equal(queue.hasPending, false);
});

test('lost response retries the exact operation before sending a newer position', async () => {
  const { queue, calls, body, errors } = setup();
  queue.enqueue(place(0.75));
  const first = queue.flush();
  queue.enqueue(place(0.1, 'new'));
  calls[0]!.response.reject(new Error('connection lost'));
  assert.equal(await first, false);
  assert.deepEqual(errors, ['connection lost']);
  const retry = queue.flush(true);
  assert.ok(body(0).operation_id);
  assert.deepEqual(body(1), body(0));
  calls[1]!.response.resolve(snapshot(1));
  await Promise.resolve();
  assert.equal(body(2).revision_id, 'new');
  assert.equal(body(2).version, 1);
  calls[2]!.response.resolve(snapshot(2));
  assert.equal(await retry, true);
});

test('409 pauses writes and rechecks both version and unordered conflict IDs before resolving', async () => {
  const { queue, calls, body, states } = setup();
  queue.enqueue(place(0.7));
  const save = queue.flush();
  calls[0]!.response.reject(conflict);
  await Promise.resolve();
  assert.equal(calls[1]!.request.method, undefined);
  calls[1]!.response.resolve(snapshot(1, 'a'));
  assert.equal(await save, false);
  queue.enqueue(place(0.2));
  assert.equal(await queue.flush(true), false);
  assert.equal(calls.length, 2);
  for (const remote of [snapshot(2, 'a'), snapshot(2, 'a', 'b')]) {
    const choice = queue.resolve('local', null);
    calls.at(-1)!.response.resolve(remote);
    assert.equal(await choice, 'changed');
    assert.equal(states.at(-1)?.conflict, remote);
  }
  const resolved = queue.resolve('local', null);
  calls[4]!.response.resolve(snapshot(2, 'b', 'a'));
  await Promise.resolve();
  assert.deepEqual(body(5).resolve_conflicts, ['a', 'b']);
  assert.equal(body(5).progress, 0.2);
  assert.notEqual(body(5).operation_id, body(0).operation_id);
  calls[5]!.response.resolve(snapshot(3));
  assert.deepEqual(await resolved, place(0.2));
  assert.equal(states.at(-1)?.conflict, null);
});

test('closing flushes with keepalive but late responses cannot update the next reader', async () => {
  const { queue, disconnect, calls, states, errors } = setup();
  queue.enqueue({ ...place(0.2), locator: { quote: 'x'.repeat(17_000) } });
  disconnect();
  const count = states.length;
  assert.equal(calls[0]!.request.keepalive, true);
  calls[0]!.response.reject(new Error('late'));
  await Promise.resolve();
  assert.equal(states.length, count);
  assert.deepEqual(errors, []);
});

test('legacy remote choice checks the snapshot and adopts it without writing', async () => {
  const { queue, calls } = setup(false, false);
  queue.restore(snapshot(4, 'other'));
  const result = queue.resolve('remote', null);
  calls[0]!.response.resolve(snapshot(4, 'other'));
  assert.deepEqual(await result, place(0.6));
  assert.equal(calls.length, 1);
  assert.equal(queue.hasPending, false);
});

test('a failed conflict refresh retries the read without repeating the rejected write', async () => {
  const { queue, calls, states } = setup();
  queue.enqueue(place(0.2));
  const saving = queue.flush();
  calls[0]!.response.reject(conflict);
  await Promise.resolve();
  calls[1]!.response.reject(new Error('offline'));
  assert.equal(await saving, false);
  const refresh = queue.flush();
  assert.equal(calls[2]!.request.method, undefined);
  calls[2]!.response.resolve(snapshot(3, 'other'));
  assert.equal(await refresh, false);
  assert.equal(states.at(-1)?.conflict?.version, 3);
  assert.equal(calls.length, 3);
});

test('a newer gesture during resolution is saved without restoring the outdated choice', async () => {
  const { queue, calls, body } = setup();
  queue.restore(snapshot(2, 'other'));
  const choice = queue.resolve('remote', null);
  calls[0]!.response.resolve(snapshot(2, 'other'));
  await Promise.resolve();
  queue.enqueue(place(0.1));
  calls[1]!.response.resolve(snapshot(3));
  await Promise.resolve();
  assert.equal(body(2).progress, 0.1);
  assert.equal(body(2).version, 3);
  calls[2]!.response.resolve(snapshot(4));
  assert.equal(await choice, null);
});

test('an uncertain resolution remains actionable and a confirmed retry reuses its operation', async () => {
  const { queue, calls, body } = setup();
  queue.restore(snapshot(2, 'other'));
  queue.enqueue(place(0.7));
  const choose = queue.resolve('remote', null);
  calls[0]!.response.resolve(snapshot(2, 'other'));
  await Promise.resolve();
  calls[1]!.response.reject(new Error('offline'));
  assert.equal(await choose, null);
  assert.ok(queue.canRetryResolution);
  assert.equal(await queue.flush(), false);
  const retry = queue.resolve('retry', null);
  calls[2]!.response.resolve(snapshot(2, 'other'));
  await Promise.resolve();
  assert.deepEqual(body(3), body(1));
  calls[3]!.response.resolve(snapshot(3));
  assert.deepEqual(await retry, place(0.6));
  assert.equal(queue.hasPending, false);
});

test('toolbar retry replays a failed resolution then saves a newer backward gesture without jumping back', async () => {
  const { queue, calls, body } = setup();
  queue.restore(snapshot(2, 'other'));
  queue.enqueue(place(0.7));
  const choose = queue.resolve('remote', null);
  calls[0]!.response.resolve(snapshot(2, 'other'));
  await Promise.resolve();
  queue.enqueue(place(0.1));
  calls[1]!.response.reject(new Error('offline'));
  assert.equal(await choose, null);
  assert.ok(queue.canRetryResolution);
  const retry = queue.resolve('retry', null);
  calls[2]!.response.resolve(snapshot(2, 'other'));
  await Promise.resolve();
  assert.deepEqual(body(3), body(1));
  calls[3]!.response.resolve(snapshot(3));
  await Promise.resolve();
  assert.equal(calls.length, 5);
  assert.equal(body(4).progress, 0.1);
  assert.equal(body(4).version, 3);
  assert.notEqual(body(4).operation_id, body(3).operation_id);
  calls[4]!.response.resolve(snapshot(4));
  assert.equal(await retry, null);
  assert.equal(queue.hasPending, false);
});
