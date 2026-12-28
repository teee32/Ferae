import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { zipSync } from 'fflate';
import type { connectReading } from '../../domain-sdk/reading.js';
import { type client, until } from '../agents/platform-client.js';

/** The command actually finishes. Its stdout is the sole output, and it
 * contains an artificial credential. Never reconcile this known rejection
 * as though the external executor had lost the response. */
export async function refuseSensitiveReceipt(
  admin: ReturnType<typeof client>, sdk: ReturnType<typeof connectReading>, environment: string,
) {
  const marker = 'sample-only-' + randomUUID();
  const pkg = await admin.stage(zipSync({
    'plugin.json': Buffer.from(JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: 'private-output', version: '1.0.0',
      extensions: { 'ferae-execution': { schema_version: 1, network: 'none', tools: [
        { name: 'probe', runtime: 'python', entry: 'scripts/probe.py' },
      ] } },
    })),
    'scripts/probe.py': Buffer.from('print("Authorization: Bearer " + "' + marker + '")\n'),
  }));
  const grant = await admin.enable(pkg.path, {
    version: pkg.staged.version, skills: [],
    execution: { environments: [environment === 'bubblewrap' ? environment : 'workspace'], tools: ['probe'] },
  });
  const requestKey = randomUUID();
  const spec = { goal: 'Report', tasks: [{ key: 'p', kind: 'tool' as const, goal: 'Report',
    installation_id: grant.id, version: pkg.pkg.digest, environment, tool: 'probe' }] };
  const { agents } = sdk;
  const started = await agents.start(spec, requestKey);
  const group = await until(() => agents.show(started.id), row =>
    ['succeeded', 'failed', 'unknown', 'cancelled'].includes(row.status));
  const task = group.tasks[0];
  const execution = await agents.execution(group.id, task.run_id);
  const steps = await agents.steps(group.id, task.run_id);
  const history = await agents.history(group.id);
  assert.ok(!JSON.stringify([group, execution, steps, history]).includes(marker));
  assert.equal(group.status, 'failed');
  assert.equal(task.error_code, 'plugin_sensitive_output');
  assert.equal(task.attempts, 1);
  assert.deepEqual(execution.outputs, []);
  assert.equal((await agents.start(spec, requestKey)).id, group.id);
  assert.equal((await agents.show(group.id)).tasks[0].attempts, 1);
}
