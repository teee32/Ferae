import assert from 'node:assert/strict';
import test from 'node:test';
import { createUploadWorker } from '../../server/uploads/worker.js';

test('upload errors and document cleanup failures do not skip or accelerate draft collection', async () => {
  let time = 0;
  const calls: string[] = [];
  const worker = createUploadWorker(
    async () => { calls.push('upload'); throw new Error('unavailable'); },
    async () => { calls.push('documents'); time += 500; throw new Error('unavailable'); },
    async () => { calls.push('drafts'); time += 250; throw new Error('unavailable'); },
    () => time,
  );
  await worker.tick();
  assert.deepEqual(calls.splice(0), ['upload', 'documents', 'drafts']);
  time += 29_999;
  await worker.tick();
  assert.deepEqual(calls.splice(0), ['upload']);
  time++;
  await worker.tick();
  assert.deepEqual(calls, ['upload', 'documents', 'drafts']);
});

test('completion and timer ticks share a serial cleanup pass', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const calls: string[] = [];
  const worker = createUploadWorker(
    async () => { calls.push('upload'); },
    async () => { calls.push('documents'); entered.resolve(); await release.promise; },
    async () => { calls.push('drafts'); },
  );
  const pending = worker.tick();
  await entered.promise;
  assert.equal(worker.tick(), pending);
  assert.deepEqual(calls, ['upload', 'documents']);
  release.resolve();
  await pending;
  assert.deepEqual(calls, ['upload', 'documents', 'drafts']);
});

test('shutdown before a queued tick prevents a new claim', async () => {
  let started = false;
  const track = async () => { started = true; };
  const worker = createUploadWorker(track, track, track);
  worker.tick();
  await worker.stop();
  assert.equal(started, false);
});

const phases = ['upload', 'documents', 'drafts'];
for (const phase of phases) {
  test('shutdown during ' + phase + ' waits for current work and starts no further cleanup', async () => {
    const entered = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    const calls: string[] = [];
    let signal: AbortSignal;
    const step = async (name: string) => {
      calls.push(name);
      if (name === phase) {
        entered.resolve(signal);
        await release.promise;
      }
    };
    const worker = createUploadWorker(
      async current => { signal = current; await step('upload'); },
      () => step('documents'),
      () => step('drafts'),
    );
    const pending = worker.tick();
    const active = await entered.promise;
    assert.equal(worker.stop(), pending);
    assert.ok(active.aborted);
    release.resolve();
    await pending;
    await worker.tick();
    assert.deepEqual(calls, phases.slice(0, phases.indexOf(phase) + 1));
  });
}
