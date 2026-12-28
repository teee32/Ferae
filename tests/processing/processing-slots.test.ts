import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { ProcessingWorker } from '../../server/processing/client.js';

test('aborting a queued request frees capacity before an occupied slot returns', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-queued-abort-'));
  const script = join(root, 'ready.mjs');
  // Nothing may reach the pipe while the first request is still preparing.
  await writeFile(script, `process.stdout.write(JSON.stringify({
    kind:'ready',protocol_version:1,engine_version:'vibe-processing-1'
  })+'\\n');process.stdin.on('data', () => process.exit(2));`);
  const worker = new ProcessingWorker(root, process.execPath, [script]);
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const waiting = Array.from({ length: 31 }, () => new AbortController());
  const attempts: Promise<void>[] = [];
  let prepared = 0;
  const stop = new Error('finished queue test');
  const submit = (signal: AbortSignal) => worker.runPrepared('split_utf16', async () => {
    prepared++;
    throw new Error('cancelled request prepared input');
  }, async () => undefined, signal);
  try {
    const active = worker.runPrepared('split_utf16', async () => {
      entered.resolve();
      await gate.promise;
      throw stop;
    }, async () => undefined);
    attempts.push(assert.rejects(active, stop));
    await Promise.race([entered.promise, active]);
    let cancelled = false;
    for (const signal of waiting) {
      const result = assert.rejects(submit(signal.signal), { name: 'AbortError' });
      attempts.push(result);
      if (signal === waiting[0]) void result.then(() => { cancelled = true; });
    }
    await assert.rejects(submit(new AbortController().signal), { code: 'processing_queue_full' });
    waiting[0]!.abort();
    await nextTurn();
    assert.equal(cancelled, true, 'a queued cancellation waited for the active document');
    const replacement = new AbortController();
    attempts.push(assert.rejects(submit(replacement.signal), { name: 'AbortError' }));
    replacement.abort();
    await assert.rejects(submit(replacement.signal), { name: 'AbortError' });
  } finally {
    for (const controller of waiting) controller.abort();
    gate.resolve();
    try { await Promise.all(attempts); }
    finally { worker.close(); await rm(root, { recursive: true, force: true }); }
  }
  assert.equal(prepared, 0);
});
