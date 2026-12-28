/** Verify the shared Workbench contract on a dedicated Linux test target. */
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { execute } from '../server/execution/client.ts';
import { LinuxEnvironment } from '../server/execution/environment.ts';
import { environmentContract } from '../tests/workbench/environment-contract.ts';
import { execute as run } from '../server/workbench/environment.ts';

const [owner, target, mode = 'workspace'] = process.argv.slice(2);
assert.ok(owner && target, 'Pass a test owner UUID and a dedicated test target');
const id = randomUUID();
const binding = { id, owner, target, mode, directory: '' };
await execute({ ...binding, op: 'attach' });
try {
  const host = new LinuxEnvironment(async selected => {
    assert.equal(selected, id);
    return binding;
  });
  console.log(await host.capabilities(id));
  await environmentContract(host, id);
  const result = await run(host, id, {
    id: randomUUID() + '-0-0', program: 'node', args: ['-e', 'console.log(17)'], inputs: {}, outputs: [],
  }, AbortSignal.timeout(30000));
  assert.equal(Buffer.from(result.stdout).toString(), '17\n');
  console.log('Workbench Environment contract passed');
} finally {
  await execute({ ...binding, op: 'delete', confirm: id });
}
