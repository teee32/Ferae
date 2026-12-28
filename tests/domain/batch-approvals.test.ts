import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { connectReading } from '../../domain-sdk/reading.js';
import { fixture } from './database.js';

test('one review authorizes only the enumerated operations and never a range of parameters', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { db, app, owner, member, workspace } = await fixture(t, async () => {
    const { projectExecutors } = await import('../../server/handoff/domains.js');
    return { executors: projectExecutors() };
  });
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const project_id = randomUUID();
  const user = async (role: string) => (await db.query<{ id: string }>(
    'SELECT id FROM users WHERE workspace_id=$1 AND role=$2', [workspace, role],
  )).rows[0]!.id;
  const manager = await user('owner');
  await db.query('INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,$4)',
    [project_id, workspace, manager, 'Compare five measurements']);
  await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')",
    [project_id, await user('member')]);
  const client = connectReading({ api, project_id, headers: owner });
  const editor = connectReading({ api, project_id, headers: member });
  const tool = { tool: 'plot_csv', version: '1', environment: 'local' };
  const operation = (id: string) => ({ ...tool, kind: 'svg', input_version_ids: [id] });
  const inputs: string[] = [];
  for (const mass of [2600, 2700, 2800, 2900, 3000]) {
    inputs.push((await client.save({ kind: 'csv' }, 'sample,mass\nA,' + mass + '\n')).id);
  }
  const request = async (index: number) => (await client.approvals.request(operation(inputs[index]!))).id;
  const entry = async (id: string) => (await client.approvals.list({ id })).items[0]!;
  const body = (ids: string[]) => ({
    ids, expires_at: new Date(Date.now() + 900_000).toISOString(), reason: 'Generate one chart per selected sample',
  });
  const approve = (ids: string[]) => client.approvals.approveBatch(body(ids));
  const policy = async (mode: 'budget' | 'each') => {
    const pending = await editor.constraints.propose({
      title: 'Chart access', reason: 'Require explicit review',
      rule: { scope: { tool: tool.tool, kind: 'svg' }, check: { type: 'approval', mode } },
    });
    await client.constraints.review(pending.constraint_id, {
      action: 'approve', revision: pending.revision, reason: 'Reviewed',
    });
  };
  const early = await request(0);
  await policy('budget');
  await t.test('a changed policy, a different user or a rejected last entry leaves no partial grants or events', async () => {
    const a = await request(1);
    await assert.rejects(approve([a, early]), { code: 'approval_changed' });
    const other = await editor.approvals.request(operation(inputs[2]!));
    await assert.rejects(approve([a, other.id]), { code: 'approval_not_found' });
    await assert.rejects(editor.approvals.approveBatch(body([a, other.id])), { status: 403 });
    const sorted = [a, await request(2)].sort();
    await client.approvals.review(sorted[1]!, { action: 'reject', reason: 'Change the second sample' });
    await assert.rejects(approve(sorted), { code: 'approval_changed' });
    for (const id of [early, sorted[0]!, other.id]) {
      const row = await entry(id);
      assert.equal(row.status, 'pending');
      assert.deepEqual(row.events, []);
    }
  });
  await t.test('the selection cannot repeat an input, mix environments or exceed five approvals', async () => {
    const a = await request(0);
    const remote = await client.approvals.request({ ...operation(inputs[1]!), environment: 'remote' });
    await assert.rejects(approve([a, a.toUpperCase()]), { status: 400 });
    await assert.rejects(approve([a, await request(0)]), { code: 'approval_batch_mismatch' });
    await assert.rejects(approve([a, remote.id]), { code: 'approval_batch_mismatch' });
    await assert.rejects(approve([a, ...Array.from({ length: 5 }, () => randomUUID())]), { status: 400 });
    assert.equal((await entry(a)).status, 'pending');
  });
  await t.test('concurrent overlapping decisions grant once, retain order and charge once for the same key', async () => {
    const ids = await Promise.all(inputs.map((_, i) => request(i)));
    const choices = [ids, ids.toReversed()];
    const attempts = await Promise.allSettled(choices.map(approve));
    const index = attempts.findIndex(r => r.status === 'fulfilled');
    const granted = attempts[index];
    assert.ok(granted?.status === 'fulfilled');
    const lost = attempts[1 - index];
    assert.ok(lost?.status === 'rejected');
    assert.equal(lost.reason.code, 'approval_changed');
    assert.deepEqual(granted.value.items.map(item => item.id), choices[index]);
    for (const item of granted.value.items) {
      assert.equal(item.status, 'approved');
      assert.equal(item.max_runs, 1);
      assert.equal(item.used_runs, 0);
      const row = await entry(item.id);
      assert.deepEqual(row.events.map(e => [e.actor_id, e.action, e.reason]), [[manager, 'approve', body(ids).reason]]);
    }
    const approval_id = ids[0]!;
    const target = { kind: 'svg', approval_id, input_version_ids: [inputs[0]!] };
    await assert.rejects(client.run(tool, { ...target, input_version_ids: [inputs[1]!] }), { code: 'approval_required' });
    const key = randomUUID();
    const run = await client.run(tool, target, key);
    assert.equal((await client.run(tool, target, key)).id, run.id);
    await assert.rejects(client.run(tool, target), { code: 'approval_required' });
    assert.equal((await entry(approval_id)).used_runs, 1);
    await client.approvals.review(ids[1]!, { action: 'revoke', reason: 'Stop this option' });
    await assert.rejects(client.run(tool, { ...target, approval_id: ids[1]!, input_version_ids: [inputs[1]!] }),
      { code: 'approval_required' });
    assert.equal((await entry(ids[2]!)).status, 'approved');
  });
  await t.test('a policy requiring each operation to be reviewed independently still permits the original single review', async () => {
    await policy('each');
    const a = await request(3);
    const b = await request(4);
    await assert.rejects(approve([a, b]), { code: 'approval_each_required' });
    const { reason, expires_at } = body([a]);
    await client.approvals.review(a, { action: 'approve', max_runs: 1, reason, expires_at });
    assert.equal((await entry(a)).status, 'approved');
    assert.equal((await entry(b)).status, 'pending');
  });
});
