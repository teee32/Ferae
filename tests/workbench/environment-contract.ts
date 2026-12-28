import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Environment } from '../../server/workbench/environment.js';

// Shared local/SSH conformance fixture. Requires a trusted Node executable.
export async function environmentContract(host: Environment, env: string) {
  const caps = await host.capabilities(env);
  assert.equal(caps.id, env);
  assert(caps.programs.includes('node'));
  const id = randomUUID();
  const job = {
    id,
    program: 'node',
    args: ['-e', "require('fs').copyFileSync('input','out',1)"],
    inputs: { input: Buffer.from([0, 1, 255, 128]) },
    outputs: ['out'],
  };
  await Promise.all([host.submit(env, job), host.submit(env, job)]);
  await assert.rejects(host.submit(env, { ...job, args: ['--version'] }));
  const timeout = AbortSignal.timeout(30000);
  while ((await host.status(env, id)) === 'running') await delay(50, undefined, { signal: timeout });
  assert.equal(await host.status(env, id), 'succeeded');
  const file = async () => Buffer.from((await host.collect(env, id)).out);
  assert.deepEqual(await file(), job.inputs.input);
  await host.submit(env, job);
  assert.equal(await host.status(env, id), 'succeeded');
  assert.deepEqual(await file(), job.inputs.input);
  const slow = randomUUID();
  await host.submit(env, { ...job, id: slow, args: ['-e', 'setInterval(()=>{},5000)'] });
  await host.cancel(env, slow);
  await host.cancel(env, slow);
  assert.equal(await host.status(env, slow), 'cancelled');
  await assert.rejects(host.collect(env, slow));
}
