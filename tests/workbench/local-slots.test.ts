import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { LocalEnvironment } from '../../server/workbench/environment.js';

test('independent local sessions share a cancellable FIFO and bound solver thread pools', async t => {
  const old = process.env.FERAE_LOCAL_CHILD_SLOTS;
  process.env.FERAE_LOCAL_CHILD_SLOTS = '1';
  t.after(() => {
    if (old === undefined) delete process.env.FERAE_LOCAL_CHILD_SLOTS;
    else process.env.FERAE_LOCAL_CHILD_SLOTS = old;
  });
  const hosts = [new LocalEnvironment(), new LocalEnvironment()];
  const task = (code: string) => ({ id: randomUUID(), program: 'node', args: ['-e', code], inputs: {}, outputs: [] });
  const first = task('setInterval(()=>{},1000)');
  const skip = task('throw Error("cancelled before running")');
  const last = task("console.log(['OMP_NUM_THREADS','OPENBLAS_NUM_THREADS','MKL_NUM_THREADS','RAYON_NUM_THREADS'].map(k=>process.env[k]).join(','))");
  const [a,b] = hosts;
  try {
    await a.submit('local',first);
    await b.submit('local',skip);
    await b.submit('local',last);
    await b.cancel('local',skip.id);
    await delay(150);
    assert.equal(await b.status('local',skip.id),'cancelled');
    assert.equal(await b.status('local',last.id),'running');
    await a.cancel('local',first.id);
    const signal=AbortSignal.timeout(5000);
    while (await b.status('local',last.id)==='running') await delay(20,undefined,{signal});
    assert.equal(await b.status('local',last.id),'succeeded');
    assert.equal(Buffer.from((await b.collect('local',last.id)).stdout).toString().trim(),'1,1,1,1');
    assert.equal(await b.status('local',skip.id),'cancelled');
    await assert.rejects(b.collect('local',skip.id));
  } finally {
    await Promise.allSettled([a.cancel('local',first.id),b.cancel('local',skip.id),b.cancel('local',last.id)]);
  }
});
