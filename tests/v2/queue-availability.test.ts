import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { WorkAvailable } from '../../server/research/availability.js';
import { ExecutorRotation } from '../../server/runs/rotation.js';
import type { Executor } from '../../server/runs/executor.js';

test('a commit racing an empty claim is observed before sleep, without storing requests or timers', async () => {
  const queue = new WorkAvailable();
  const stop = new AbortController();
  const seen = queue.generation;
  queue.notify();
  queue.notify();
  const done = queue.wait(seen, 5000, stop.signal);
  assert.equal(getEventListeners(stop.signal, 'abort').length, 0);
  await done;
  const idle = () => queue.wait(queue.generation, 5000, stop.signal);
  const waiting = [idle(), idle()];
  assert.equal(getEventListeners(stop.signal, 'abort').length, 2);
  queue.notify();
  await Promise.all(waiting);
  assert.equal(getEventListeners(stop.signal, 'abort').length, 0);
  await queue.wait(queue.generation, 1, stop.signal);
  assert.equal(getEventListeners(stop.signal, 'abort').length, 0);
  const shutdown = idle();
  stop.abort();
  await shutdown;
  await idle();
  assert.equal(getEventListeners(stop.signal, 'abort').length, 0);
});

const fixture = (tool: string): Executor => ({
  tool,
  version: '1',
  environment: 'test',
  enabled: () => true,
  idempotent: false,
  submit: async () => ({ status: 'running' }),
  lookup: async () => ({ status: 'unknown' }),
  cancel: async () => {},
});

test('an active tool wakes its local scheduler but cannot starve reconciliation on other bindings', async () => {
  const a = fixture('idle'),
    b = fixture('needs_lookup'),
    c = fixture('new');
  const plan = new ExecutorRotation([a, b, c]);
  const stop = new AbortController();
  const seen = plan.changes.generation;
  assert.equal(plan.take(), a);
  const sleeping = plan.idle(seen, stop.signal);
  assert.equal(getEventListeners(stop.signal, 'abort').length, 1);
  plan.queued(c);
  plan.queued(c);
  await sleeping;
  assert.equal(plan.take(), c);
  // Multiple notifications while asleep produce only one hint.
  const noHints = plan.idle(plan.changes.generation, stop.signal);
  assert.equal(getEventListeners(stop.signal, 'abort').length, 1);
  plan.queued(c);
  await noHints;
  assert.equal(plan.take(), b);
  await plan.idle(plan.changes.generation, stop.signal);
  assert.equal(plan.take(), c);
  const turns = Array.from({ length: 8 }, () => {
    plan.queued(c);
    return plan.take().tool;
  });
  assert.deepEqual(
    turns,
    [c, c, a, c, b, c, c, c].map((tool) => tool.tool),
  );
});
