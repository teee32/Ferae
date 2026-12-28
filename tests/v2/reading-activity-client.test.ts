import test from 'node:test';
import assert from 'node:assert/strict';
import { ReadingActivitySession } from '../../sdk/client/src/protocol/reader/reading-activity.js';

test('only a foreground rendered revision is recorded, once per reader lifetime', async () => {
  const calls: string[] = [];
  const session = new ReadingActivitySession(async revision => { calls.push(revision); });
  await session.record('first', false);
  assert.deepEqual(calls, []);
  await session.record('first', true);
  await session.record('first', true); // resize, refocus and re-render
  await session.record('second', true);
  await session.record('first', true); // return to a revision already opened
  assert.deepEqual(calls, ['first', 'second']);
  session.dispose();
});

test('overlapping readiness callbacks share one request; a lost response retains its operation ID', async () => {
  const operations: string[] = [];
  let rejectRequest!: (reason: Error) => void;
  let fail = true;
  let ids = 0;
  const session = new ReadingActivitySession(async (_revision, operation) => {
    operations.push(operation);
    if (fail) await new Promise<void>((_resolve, reject) => { rejectRequest = reject; });
  }, () => `operation-${++ids}`);
  const first = session.record('revision', true);
  assert.equal(session.record('revision', true), first);
  rejectRequest(new Error('response lost'));
  await assert.rejects(first, /response lost/);
  fail = false;
  await session.record('revision', true);
  assert.deepEqual(operations, ['operation-1', 'operation-1']);
  assert.equal(ids, 1);
});

test('closing the reader aborts activity and prevents later account/lifecycle retries', async () => {
  let requests = 0;
  let signal: AbortSignal | undefined;
  const session = new ReadingActivitySession(async (_revision, _operation, incoming) => {
    requests++; signal = incoming;
    await new Promise<void>((_resolve, reject) => incoming.addEventListener('abort', () => reject(incoming.reason), { once: true }));
  });
  const request = session.record('revision', true);
  session.dispose();
  await assert.rejects(request, { name: 'AbortError' });
  assert.equal(signal?.aborted, true);
  await session.record('revision', true);
  await session.record('another-revision', true);
  assert.equal(requests, 1);
});
