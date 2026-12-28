import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { beamTool, sampleBeam } from '../../domain-sdk/engineering.js';
import { connectReading } from '../../domain-sdk/reading.js';
import { inspect } from '../../examples/visual-workflow/run.js';
import type { Executor } from '../../server/runs/executor.js';
import { fixture } from './database.js';

test('review a computed version in a later session without repeating a solver or spending two approvals', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const executors: Executor[] = [];
  const { db, app, workspace, owner, member, login } = await fixture(t, async () => {
    const { installBeam } = await import('../../server/engineering/beam.js');
    executors.push(installBeam());
    return { executors };
  });
  const project_id = randomUUID();
  const api = (await app.listen({ host: '127.0.0.1', port: 0 })) + '/api/v1';
  const readUser = async (role: string) => (await db.query<{ id: string }>(
    'SELECT id FROM users WHERE workspace_id=$1 AND role=$2', [workspace, role],
  )).rows[0]!.id;
  const editor = await readUser('member');
  await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Beam review')",
    [project_id, workspace, await readUser('owner')]);
  await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [project_id, editor]);
  const client = connectReading({ project_id, api, headers: member });
  const manager = connectReading({ project_id, api, headers: owner });
  const { workflows } = client;
  const rule = await client.constraints.propose({
    title: 'Review each CSV', reason: 'Review the produced results together with the model',
    rule: { scope: { kind: 'csv', tool: beamTool.tool }, check: { type: 'approval', mode: 'each' } },
  });
  await manager.constraints.review(rule.constraint_id, { action: 'approve', revision: 1, reason: 'Reviewed' });
  const model = await client.save({ kind: 'beam-model' }, JSON.stringify(sampleBeam));
  const plan = await workflows.create({
    name: 'Review the new beam result',
    visual: {
      concurrency: 1,
      nodes: [
        { id: 'n1', x: 0, y: 0, op: { kind: 'version' } },
        { id: 'n2', x: 240, y: 0, op: { kind: 'executor' } },
        { id: 'n3', x: 480, y: 0, op: { kind: 'executor' } },
      ],
      edges: [{ source: 'n1', target: 'n2' }, { source: 'n1', target: 'n3' }, { source: 'n2', target: 'n3' }],
    },
  });
  const { startResearchWorker } = await import('../../server/research/worker.js');
  let stop = await startResearchWorker(executors);
  try {
    const { id } = await workflows.start({
      template_id: plan.id, version: plan.version, bindings: [
        { node: 'n1', kind: 'version', version_id: model.id },
        { node: 'n2', kind: 'executor', ...beamTool, output_kind: 'beam-result' },
        { node: 'n3', kind: 'executor', ...beamTool, output_kind: 'csv' },
      ],
    });
    const read = () => inspect(client, id, AbortSignal.timeout(30_000));
    const solve = workflows.pendingApproval(await read());
    assert.ok(solve && solve.node === 'n2');
    assert.equal(solve.preview.execution_approval, undefined);
    await assert.rejects(workflows.requestExecution(solve), { status: 409 });
    await workflows.approve(solve);
    const generate = workflows.pendingApproval(await read());
    assert.ok(generate && generate.node === 'n3');
    assert.deepEqual(generate.preview.execution_approval, { mode: 'each' });
    const inputs = generate.preview.inputs.map(i => String(i.output.version_id));
    assert.equal(inputs[0], model.id);
    assert.equal((await client.version(inputs[1]!)).kind, 'beam-result');
    const { node, operation_hash } = generate;
    await assert.rejects(workflows.control(id, { action: 'approve', node, operation_hash }), { code: 'approval_required' });
    const operation = { kind: 'csv', ...beamTool, input_version_ids: [...inputs].reverse() };
    const unrelated = await client.approvals.request(operation);
    const grant = {
      action: 'approve' as const, reason: 'Only the shown inputs', max_runs: 1,
      expires_at: new Date(Date.now() + 600_000).toISOString(),
    };
    await manager.approvals.review(unrelated.id, grant);
    const attempt = (approval_id: string) => workflows.control(id, { action: 'approve', node, operation_hash, approval_id });
    await assert.rejects(attempt(unrelated.id), { code: 'approval_required' });
    const first = await workflows.requestExecution(generate);
    const withdrawn = workflows.pendingApproval(first)?.preview.execution_approval?.request_id;
    assert.ok(withdrawn);
    await manager.approvals.review(withdrawn, grant);
    await manager.approvals.review(withdrawn, { action: 'revoke', reason: 'Review again before running' });
    await assert.rejects(attempt(withdrawn), { code: 'approval_required' });
    const reapply = () => workflows.control(id, { action: 'request_approval', node, operation_hash });
    const [requested, simultaneous] = await Promise.all([reapply(), reapply()]);
    const permit = workflows.pendingApproval(requested)?.preview.execution_approval?.request_id;
    assert.ok(permit);
    assert.notEqual(permit, withdrawn);
    assert.equal(workflows.pendingApproval(simultaneous)?.preview.execution_approval?.request_id, permit);
    assert.equal((await manager.approvals.list({ id: withdrawn })).items[0]!.used_runs, 0);
    assert.notEqual(requested.event_cursor, generate.event_cursor);
    const retry = await workflows.control(id, { action: 'request_approval', node, operation_hash });
    assert.equal(workflows.pendingApproval(retry)?.preview.execution_approval?.request_id, permit);
    assert.equal((await manager.approvals.list({ status: 'pending' })).total, 1);
    const current = (await manager.approvals.list({ id: permit })).items[0]!;
    assert.equal(current.user_id, editor);
    assert.deepEqual(current.operation.input_version_ids, inputs);
    await assert.rejects(attempt(permit), { code: 'approval_required' });
    await assert.rejects(client.approvals.review(permit, grant), { status: 403 });
    await assert.rejects(manager.approvals.review(permit, { ...grant, max_runs: 5 }), { status: 409 });
    await manager.approvals.review(permit, grant);
    await stop();
    stop = await startResearchWorker(executors);
    const fresh = connectReading({ project_id, api, headers: await login(editor) });
    const resumed = fresh.workflows.pendingApproval((await fresh.workflows.status(id)).job);
    assert.ok(resumed && resumed.preview.execution_approval?.request_id === permit);
    await assert.rejects(fresh.workflows.approve(generate), { code: 'workflow_changed' });
    await assert.rejects(attempt(unrelated.id), { code: 'approval_required' });
    const outcomes = await Promise.allSettled([fresh.workflows.approve(resumed), workflows.approve(resumed)]);
    assert.equal(outcomes.filter(r => r.status === 'fulfilled').length, 1);
    const refused = outcomes.find(r => r.status === 'rejected');
    assert.equal(refused?.reason.status, 409);
    const done = await inspect(fresh, id, AbortSignal.timeout(30_000));
    assert.equal(done.status, 'succeeded', done.error ?? '');
    const decision = (await fresh.workflows.status(id)).decisions.find(d => d.node_id === node);
    assert.equal(decision?.approval_id, permit);
    assert.ok(decision.child_id);
    const record = (await manager.approvals.list({ id: permit })).items[0]!;
    assert.equal(record.used_runs, 1);
    assert.deepEqual(record.runs, [decision.child_id]);
    assert.equal((await fresh.workflows.status(id)).decisions.filter(d => d.node_id === node).length, 1);
    assert.equal((await manager.approvals.list({ id: unrelated.id })).items[0]!.used_runs, 0);
    const result = await fresh.task(decision.child_id);
    assert.ok(result.result?.version_id);
    assert.deepEqual((await fresh.version(result.result.version_id)).input_version_ids, inputs);
    assert.equal((await db.query('SELECT job_id FROM executor_runs')).rowCount, 2);
    assert.ok(!JSON.stringify(done.payload).includes(permit), 'runtime decisions do not rewrite the pinned plan');
  } finally {
    await stop();
  }
});
