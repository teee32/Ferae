import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { archivePlugin } from '../../domain-sdk/dev/package.js';
import { connectReading } from '../../domain-sdk/reading.js';
import { fixture } from '../domain/database.js';
import { client } from '../agents/platform-client.js';

test('an approved Worker dispatches only its own offline program through the private agent queue', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1' || process.env.FERAE_PLUGIN_REQUIRE_SANDBOX !== '1',
}, async t => {
  process.env.FERAE_PLUGIN_SANDBOX = 'bubblewrap';
  const { app, owner, db } = await fixture(t);
  const { processAgentTask } = await import('../../server/platform/orchestration/worker.js');
  const { readingHost } = await import('../../server/platform/reading.js');
  const host = readingHost([]);
  const { request, stage, enable } = client(app, owner);
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const { id: project } = await request('POST', 'projects', { title: 'Worker', visibility: 'private' }, 201);
  const sdk = connectReading({ api, project_id: project, headers: owner });
  const bundle = await archivePlugin('domain-sdk/examples/isolated-statistics', true);
  const { pkg, staged, path } = await stage(bundle.zip);
  const entry = 'projects/' + project + '/' + path + '/frontend';
  const sha256 = pkg.files.find((f: { path: string }) => f.path === 'ui/main.js').sha256;
  const grant = { skills: [], domain: true, frontend: { sha256, tools: ['csv_summary'] } };
  const uiOnly = await enable(path, { ...grant, version: staged.version });
  const binding = { tool: 'csv_summary', version: pkg.digest, environment: 'bubblewrap' };
  const invoke = (pin: object, call: object, status = 200, key = randomUUID()) =>
    request('POST', entry + '/invoke', { ...pin, request: call }, status, { 'idempotency-key': key });
  const csv = await sdk.save({ kind: 'csv' }, bundle.files.get('sample/observations.csv')!);
  const action = { ...binding, op: 'run', kind: 'markdown', base_id: null, input_version_ids: [csv.id] };
  assert.deepEqual((await request('GET', entry)).tools, []);
  const old = await request('GET', entry + '/status');
  await invoke(old, action, 403);
  const disabled = await request('POST', path + '/disable', { version: uiOnly.version });
  const execution = { tools: [binding.tool], environments: ['bubblewrap'] };
  const scriptOnly = await enable(path, { ...grant, execution, version: disabled.version,
    frontend: { sha256, tools: [] } });
  assert.deepEqual((await request('GET', entry)).tools, []);
  await invoke(await request('GET', entry + '/status'), action, 403);
  const reviewed = await request('POST', path + '/disable', { version: scriptOnly.version });
  const installed = await enable(path, { ...grant, execution, version: reviewed.version });
  const identity = await request('GET', entry + '/status');
  await invoke(old, action, 409);
  assert.deepEqual((await request('GET', entry)).tools, [binding]);
  await invoke(identity, { ...action, base_id: csv.id }, 403);
  await invoke(identity, { ...action, environment: 'local' }, 403);
  await invoke(identity, { ...action, version: '0'.repeat(64) }, 403);
  const json = await sdk.save({ kind: 'json' }, '{}');
  await invoke(identity, { ...action, input_version_ids: [json.id] }, 403);
  const key = randomUUID();
  const { run } = await invoke(identity, action, 200, key);
  assert.equal((await invoke(identity, action, 200, key)).run.id, run.id);
  const other = await sdk.save({ kind: 'csv' }, 'a,b\n1,4');
  await invoke(identity, { ...action, input_version_ids: [other.id] }, 409, key);
  assert.equal((await db.query('SELECT id FROM agent_groups')).rowCount, 1);
  assert.equal(await processAgentTask(host), true);
  const done = (await invoke(identity, { op: 'task', run_id: run.id })).run;
  assert.equal(done.status, 'succeeded', done.error_code);
  assert.ok(BigInt(done.event_cursor) > BigInt(run.event_cursor));
  assert.deepEqual(Object.keys(done).sort(), ['error_code', 'event_cursor', 'id', 'project_id', 'result', 'stage', 'status']);
  const version = done.result.version_id;
  const file = await invoke(identity, { op: 'read', version_id: version });
  assert.match(file.text, /算术平均值 \| 15/);
  assert.match(file.text, new RegExp(csv.sha256));
  assert.deepEqual(file.version.input_version_ids, [csv.id]);
  const enrolled = (await sdk.agents.list()).items;
  assert.equal(enrolled.length, 1);
  const receipt = await sdk.agents.execution(enrolled[0].id, run.id);
  assert.equal(receipt.items.length, 1);
  assert.equal(receipt.items[0].report.exit_code, 0);
  assert.equal(receipt.items[0].report.runtime, 'python');
  assert.equal(receipt.items[0].report.digest, pkg.digest);
  assert.equal((await invoke(identity, action, 200, key)).run.result.version_id, version);

  const cancelled = (await invoke(identity, action)).run.id;
  assert.equal((await invoke(identity, { op: 'cancel', run_id: cancelled })).run.status, 'cancelled');
  assert.equal(await processAgentTask(host), false);
  // The very same user may have started this tool outside the Worker.
  const raw = await sdk.agents.start({ goal: 'Do not expose this private run', tasks: [{
    ...binding, key: 'program', kind: 'tool', goal: 'Private', installation_id: installed.id, input_version_ids: [csv.id],
  }] }, randomUUID());
  await invoke(identity, { op: 'task', run_id: raw.tasks[0].run_id }, 403);
  await invoke(identity, { op: 'cancel', run_id: raw.tasks[0].run_id }, 403);
  assert.equal((await sdk.agents.show(raw.id)).tasks[0].status, 'ready');

  const queued = (await invoke(identity, action)).run.id;
  await request('POST', path + '/disable', { version: installed.version });
  await invoke(identity, { op: 'task', run_id: run.id }, 409);
  await invoke(identity, { op: 'cancel', run_id: queued }, 409);
  for (let i = 0; i < 2; i++) await processAgentTask(host);
  assert.equal((await db.query('SELECT phase FROM agent_tasks WHERE job_id=$1', [queued])).rows[0].phase, 'failed');
  assert.equal((await db.query('SELECT 1 FROM plugin_execution_receipts')).rowCount, 1);
  assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [queued])).rowCount, 0);
  assert.equal(Buffer.from(await sdk.download(version)).toString(), file.text);
});
