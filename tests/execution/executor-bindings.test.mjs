import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { capabilityProject } from '../contracts/capability-project.mjs';

test('personal execution aliases cannot transfer approvals, inputs or recovery to another target', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { db, owner, editor, project, api, save } = await capabilityProject(t);
  const { registerBindings, availableExecutors } = await import('../../server/runs/bindings.ts');
  const { submitRun, readRun } = await import('../../server/runs/store.ts');
  const { processRun } = await import('../../server/runs/executor.ts');
  const { createClient } = await import('../../server/external/clients.ts');
  const { digest } = await import('../../server/research/text.ts');
  const program = { tool: 'check', version: '1', environment: 'lab' };
  const first = randomUUID(), second = randomUUID();
  const base = '/projects/' + project;
  const approvals = base + '/run-approvals';
  const input = await save(editor, 'csv', 'x,y\n1,2\n');
  const operation = { ...program, input_version_ids: [input.id], kind: 'sample' };
  const approve = async () => {
    const { id } = await api(editor, approvals, operation);
    await api(owner, approvals + '/' + id + '/review', {
      action: 'approve', reason: 'Fixed instrument', max_runs: 3,
      expires_at: new Date(Date.now() + 600_000).toISOString(),
    });
    return id;
  };
  const before = await approve();
  const calls = [];
  const bound = (id, command = 'current', user = editor) => ({
    ...program, enabled: () => true, idempotent: true,
    binding: { user_id: user.id, project_id: project, environment_id: id, configuration_hash: digest(command) },
    async submit() { calls.push('submit'); return { status: 'running' }; },
    async lookup() { calls.push('lookup'); return { status: 'missing' }; },
    async cancel() { calls.push('cancel'); },
  });
  const correct = bound(first);
  const replacement = bound(second);
  const changed = bound(first, 'other-command');
  const personal = bound(randomUUID(), 'current', owner);
  const wrong = { ...correct, binding: undefined };
  const makeClient = executor => createClient(editor, project, {
    label: 'Instrument', expires_at: new Date(Date.now() + 600_000).toISOString(), scopes: ['run.submit','run.read'],
    version_ids: [input.id], output_kinds: ['sample'], tools: [program],
  }, [executor]);
  const oldGrant = await makeClient(wrong);
  const pending = await api(editor, approvals, operation);
  const pair = [personal, correct];
  await registerBindings(pair);
  assert.deepEqual(await availableExecutors(pair, editor.id, project), []);
  await api(editor, approvals, operation, 409);
  for (const current of [...pair, replacement]) {
    await db.query(`INSERT INTO research_environments(id,owner_id,project_id,target,mode)
      VALUES($1,$2,$3,'local','workspace')`, [current.binding.environment_id,current.binding.user_id,project]);
  }
  await registerBindings([changed]);
  await registerBindings([replacement]);
  await registerBindings(pair);
  assert.deepEqual(await availableExecutors(pair, editor.id, project), [correct]);
  assert.deepEqual(await availableExecutors(pair, owner.id, project), [personal]);
  assert.deepEqual(await availableExecutors([wrong], editor.id, project), []);
  await assert.rejects(makeClient(wrong), { statusCode: 403 });
  await api(owner, approvals + '/' + pending.id + '/review', {
    action: 'approve', reason: 'New target', max_runs: 1, expires_at: new Date(Date.now() + 600_000).toISOString(),
  }, 409);
  const { client } = await makeClient(correct);
  const approval = await approve();
  const body = { ...operation, project_id: project };
  await assert.rejects(submitRun(editor, body, randomUUID(), pair, oldGrant.client.id), { code: 'external_denied' });
  const submit = executor => submitRun(editor, { ...body, approval_id: approval }, randomUUID(), [executor]);
  await assert.rejects(submitRun(editor, { ...body, approval_id: before }, randomUUID(), pair), { code: 'approval_required' });
  for (const e of [changed, replacement]) {
    assert.deepEqual(await availableExecutors([e], editor.id, project), []);
    await assert.rejects(makeClient(e), { statusCode: 403 });
    await assert.rejects(submit(e), { code: 'tool_unavailable' });
    await assert.rejects(submitRun(editor, body, randomUUID(), [e], client.id), { code: 'tool_unavailable' });
  }
  await assert.rejects(submit(wrong), { code: 'tool_unavailable' });
  const snapshot = await submitRun(editor, { ...body, approval_id: approval }, randomUUID(), pair);
  const records = await api(owner, approvals);
  assert.equal(records.items.find(row => row.id === approval).used_runs, 1);
  for (const value of [client, snapshot, records]) {
    assert.ok(!JSON.stringify(value).includes(first));
    assert.ok(!JSON.stringify(value).includes(digest('current')));
  }
  assert.equal(await processRun(correct), true);
  assert.equal((await readRun(editor, snapshot.id)).stage, 'waiting_external');
  assert.deepEqual(calls, ['submit']);
  await db.query("UPDATE research_jobs SET available_at=now() WHERE id=$1", [snapshot.id]);
  assert.equal(await processRun(replacement), true);
  const failed = await readRun(editor, snapshot.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error_code, 'tool_unavailable');
  assert.deepEqual(calls, ['submit']);
  assert.equal((await db.query('SELECT environment_id FROM executor_runs WHERE job_id=$1', [snapshot.id])).rows[0].environment_id, first);
  const next = { ...replacement, version: '2' };
  // The configured account may be provisioned after server startup.
  assert.deepEqual(await availableExecutors([next], editor.id, project), [next]);
  const delegated = await submitRun(editor, body, randomUUID(), pair, client.id);
  assert.equal(delegated.status, 'queued');
  const waiting = await api(editor, approvals, operation);
  const count = (await api(owner, approvals)).total;
  await db.query('UPDATE research_environments SET deleted_at=now() WHERE id=$1', [first]);
  await api(editor, approvals, operation, 409);
  await api(owner, approvals + '/' + waiting.id + '/review', {
    action: 'approve', reason: 'Disconnected', expires_at: new Date(Date.now() + 600_000).toISOString(),
  }, 409);
  const after = await api(owner, approvals);
  assert.equal(after.total, count);
  assert.equal(after.items.find(row => row.id === waiting.id).status, 'pending');
  await api(owner, approvals + '/' + waiting.id + '/review', { action: 'reject', reason: 'Removed' });
  await api(owner, approvals + '/' + approval + '/review', { action: 'revoke', reason: 'Removed' });
  assert.equal(await processRun(correct), true);
  assert.equal((await readRun(editor, delegated.id)).status, 'failed');
  assert.deepEqual(calls, ['submit']);
});
