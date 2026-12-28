import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { capabilityProject } from '../contracts/capability-project.mjs';

test('executor stops delegated work without changing the recorded reason for failure', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { api, db, project, owner, editor, save } = await capabilityProject(t, { executors: [] });
  const { processRun, startExecutors } = await import('../../server/runs/executor.ts');
  const { readRun, submitRun } = await import('../../server/runs/store.ts');
  const { HttpError } = await import('../../server/errors.ts');
  const { digest } = await import('../../server/research/text.ts');
  const file = await save(owner, 'csv', 'x,y\n1,2\n');
  const target = { tool: 'compute', version: '1', environment: randomUUID() };
  const operation = { ...target, input_version_ids: [file.id], kind: 'csv' };
  const binding = { user_id: editor.id, project_id: project };
  const path = '/projects/' + project + '/run-approvals';
  const review = (id, decision) => api(owner, path + '/' + id + '/review', decision);
  const revoke = id => review(id, { action: 'revoke', reason: 'Stop the calculation' });
  const approve = async () => (await review((await api(editor, path, operation)).id, {
    action: 'approve', reason: 'One calculation', max_runs: 1, expires_at: new Date(Date.now() + 3600000).toISOString(),
  })).id;
  const cancelled = [], attempts = [], foreign = [];
  let loseReceipt;
  const executor = {
    ...target, binding, enabled: () => true, idempotent: true,
    async lookup() { assert.fail('unexpected lookup'); },
    async cancel(handle) {
      cancelled.push([handle.user_id, handle.project_id, handle.run_id, handle.external_id]);
      const receipt = await db.query('SELECT last_checked_at FROM executor_runs WHERE job_id=$1', [handle.run_id]);
      attempts.push(receipt.rows[0].last_checked_at.getTime());
      if (handle.run_id === loseReceipt) {
        loseReceipt = undefined;
        throw new Error('lost cancellation receipt');
      }
    },
  };
  const submit = approval_id => submitRun(editor, { project_id: project, ...operation, approval_id }, randomUUID(), [executor]);
  const stopRemote = async (id, selected = executor) => {
    const others = [
      { binding: { ...binding, user_id: owner.id } },
      { binding: { ...binding, project_id: randomUUID() } },
      { environment: randomUUID() },
    ].map(scope => ({ ...selected, ...scope, async cancel(h) { foreign.push(h.run_id); } }));
    const stop = startExecutors([...others, selected]);
    try {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        if ((await db.query('SELECT cancel_sent_at FROM executor_runs WHERE job_id=$1', [id])).rows[0].cancel_sent_at) return;
        await delay(100);
      }
      assert.fail('missing cancellation acknowledgement');
    } finally { await stop(); }
  };

  await t.test('revoke a live approval before the remote returns an ID, retry cancel and reject a late success', async () => {
    const started = Promise.withResolvers(), late = Promise.withResolvers();
    executor.submit = async request => { started.resolve(request); return late.promise; };
    const approval = await approve();
    const { id } = await submit(approval);
    const running = processRun(executor);
    const request = await Promise.race([started.promise, running.then(() => null)]);
    assert.equal(request?.run_id, id);
    try {
      await revoke(approval);
      assert.equal(await running, true);
      assert.equal(request.signal.aborted, true);
      assert.equal((await readRun(editor, id)).error_code, 'approval_required');
      const due = async () => (await db.query('SELECT cancel_due_at FROM executor_runs WHERE job_id=$1', [id])).rows[0].cancel_due_at;
      assert.ok(await due());
      loseReceipt = id;
      // Two workers find the same pending cancellation. Only one may claim
      // it and the retry deadline must survive a missing reply.
      await Promise.all([stopRemote(id), stopRemote(id)]);
      assert.equal(await due(), null);
      const expected = [editor.id, project, id, null];
      assert.deepEqual(cancelled, [expected, expected]);
      assert.ok(attempts[1] - attempts[0] >= 5000, 'do not retry cancellation on every worker tick');
      assert.deepEqual(foreign, []);
    } finally {
      const bytes = Buffer.from('x,y\n2,4\n');
      late.resolve({ status: 'succeeded', content: { byte_size: bytes.length, sha256: digest(bytes) }, bytes: [bytes] });
      await running;
    }
    await delay(0);
    const job = await readRun(editor, id);
    assert.equal(job.status, 'failed');
    assert.equal(job.error_code, 'approval_required');
    assert.equal(job.submit_reservations, 1);
    assert.equal((await api(owner, path)).items.find(row => row.id === approval).used_runs, 1);
    assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [id])).rowCount, 0);
  });

  await t.test('only dispatched authorization failures require remote cancellation', async () => {
    const approval = await approve();
    const early = await submit(approval);
    await revoke(approval);
    await processRun(executor);
    const blocked = await readRun(editor, early.id);
    assert.equal(blocked.error_code, 'approval_required');
    assert.equal(blocked.submit_reservations, 0);
    assert.equal((await db.query('SELECT cancel_due_at FROM executor_runs WHERE job_id=$1', [early.id])).rows[0].cancel_due_at, null);
    cancelled.length = 0;
    const expected = [];
    for (const [status, code] of [[422, 'invalid_output'], [422, 'constraint_violation'],
      [403, 'approval_changed'], [403, 'knowledge_changed']]) {
      executor.submit = async () => { throw new HttpError(status, code, 'private'); };
      const { id } = await submit();
      assert.equal(await processRun(executor), true);
      assert.equal((await readRun(editor, id)).error_code, code);
      if (status === 403) {
        await stopRemote(id);
        expected.push([editor.id, project, id, null]);
      }
    }
    assert.deepEqual(foreign, []);
    assert.deepEqual(cancelled, expected);
  });

  await t.test('a local cancellation stays local and a missing remote acknowledgement is retried with backoff', async () => {
    const local = await submit();
    await api(editor, '/jobs/' + local.id + '/cancel', {});
    cancelled.length = 0;
    attempts.length = 0;
    const remote = randomUUID();
    executor.submit = async () => ({ status: 'running', external_id: remote });
    const dispatched = await submit();
    assert.equal(await processRun(executor), true);
    await api(editor, '/jobs/' + dispatched.id + '/cancel', {});
    loseReceipt = dispatched.id;
    await stopRemote(dispatched.id);
    const target = [editor.id, project, dispatched.id, remote];
    assert.deepEqual(cancelled, [target, target]);
    assert.ok(attempts[1] - attempts[0] >= 5000);
    assert.equal((await readRun(editor, local.id)).submit_reservations, 0);
    assert.equal((await readRun(editor, dispatched.id)).status, 'cancelled');
    assert.deepEqual(foreign, []);
  });

  await t.test('a restarted worker cancels only the pending task of a disabled MCP delegate', async t => {
    const { delegatedMcpFixture } = await import('../plugins/mcp-fixture.ts');
    const { mcpAgentExecutor } = await import('../../server/external/delegate.ts');
    const remote = await delegatedMcpFixture(t);
    let enabled = true;
    const tool = { ...target, tool: 'remote-review' };
    const adapter = () => mcpAgentExecutor({
      ...tool, binding, remoteTool: 'approved_review', enabled: () => enabled,
      async connection() { return { url: remote.url, headers: {} }; },
    });
    const agent = adapter();
    const queue = () => submitRun(editor, { project_id: project, ...operation, ...tool }, randomUUID(), [agent]);
    const reply = (task_id, result) => {
      remote.reply = { content: [{ type: 'text', text: JSON.stringify({ task_id, ...result }) }] };
    };

    const local = await queue();
    enabled = false;
    assert.equal(await processRun(agent), true);
    assert.equal((await readRun(editor, local.id)).submit_reservations, 0);

    enabled = true;
    const finished = await queue();
    const bytes = Buffer.from('x,y\n1,2\n');
    reply(finished.id, { status: 'succeeded', data_base64: bytes.toString('base64'), sha256: digest(bytes) });
    // The accepted request completes. Only publication sees the disabled flag.
    remote.callHook = () => { enabled = false; };
    assert.equal(await processRun(agent), true);
    assert.equal((await readRun(editor, finished.id)).error_code, 'tool_unavailable');

    remote.callHook = undefined;
    enabled = true;
    const pending = await queue();
    reply(pending.id, { status: 'running' });
    assert.equal(await processRun(agent), true);
    assert.equal((await readRun(editor, pending.id)).stage, 'waiting_external');
    enabled = false;
    reply(pending.id, { status: 'cancelled' });
    await stopRemote(pending.id, adapter());
    const calls = remote.requests.filter(r => r.method === 'tools/call').map(r => r.params.arguments);
    assert.deepEqual(calls.map(c => [c.action, c.task_id]), [
      ['submit', finished.id], ['submit', pending.id], ['cancel', pending.id],
    ]);
    assert.deepEqual(foreign, []);
    for (const { id } of [local, finished, pending]) {
      const run = await readRun(editor, id);
      assert.equal(run.status, 'failed');
      assert.equal(run.error_code, 'tool_unavailable');
      assert.equal(run.result, null);
      const state = (await db.query(`SELECT x.cancel_sent_at,j.progress->>'stage' AS stage
        FROM executor_runs x JOIN research_jobs j ON j.id=x.job_id WHERE x.job_id=$1`, [id])).rows[0];
      assert.equal(Boolean(state.cancel_sent_at), id === pending.id);
      assert.equal(state.stage === 'dispatch_refused', id === pending.id);
      assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [id])).rowCount, 0);
    }
  });

  await t.test('a changed target head stops only the outstanding remote computation', async () => {
    const first = await save(owner, 'csv', 'x,y\n1,1\n');
    const targetHead = version => ({ artifact_id: first.artifact_id, expected_version_id: version.id });
    const queue = version => submitRun(editor, {
      project_id: project, ...operation, ...targetHead(version),
    }, randomUUID(), [executor]);
    cancelled.length = 0;
    const submissions = [];
    const remote = randomUUID();
    const finished = await queue(first);
    const bytes = Buffer.from('x,y\n4,4\n');
    let second, local;
    executor.submit = async ({ run_id }) => {
      submissions.push(run_id);
      if (run_id !== finished.id) return { status: 'running', external_id: remote };
      return {
        status: 'succeeded', content: { byte_size: bytes.length, sha256: digest(bytes) },
        bytes: (async function* () {
          // The remote program has finished. A writer wins while its output
          // is being streamed, so only the final publication sees the conflict.
          local = await queue(first);
          second = await save(owner, 'csv', 'x,y\n2,2\n', targetHead(first));
          yield bytes;
        })(),
      };
    };
    assert.equal(await processRun(executor), true);
    assert.equal((await readRun(editor, finished.id)).error_code, 'version_conflict');
    assert.equal(await processRun(executor), true);
    assert.equal((await readRun(editor, local.id)).submit_reservations, 0);

    const pending = await queue(second);
    assert.equal(await processRun(executor), true);
    assert.equal((await readRun(editor, pending.id)).stage, 'waiting_external');
    const latest = await save(owner, 'csv', 'x,y\n3,3\n', targetHead(second));
    // The restarted worker must stop the existing remote run by its receipt.
    // The other queued job must not leave this server or emit a cancellation.
    await stopRemote(pending.id);
    assert.deepEqual(submissions, [finished.id, pending.id]);
    assert.deepEqual(cancelled, [[editor.id, project, pending.id, remote]]);
    assert.deepEqual(foreign, []);
    for (const { id } of [finished, pending, local]) {
      const job = await readRun(editor, id);
      assert.equal(job.status, 'failed');
      assert.equal(job.error_code, 'version_conflict');
      assert.equal(job.submit_reservations, id === local.id ? 0 : 1);
      assert.equal(job.result, null);
      assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [id])).rowCount, 0);
    }
    assert.equal((await api(editor, '/artifacts/' + first.artifact_id)).id, latest.id);
  });

  await t.test('a new execution ban stops a remote run but a rejected measurement never sends cancel', async () => {
    const rules = '/projects/' + project + '/constraints';
    async function activate(check) {
      const proposal = await api(editor, rules, {
        title: 'Measurement policy', reason: 'Review operation', rule: { scope: { tool: target.tool }, check },
      });
      await api(owner, rules + '/' + proposal.constraint_id + '/review', {
        action: 'approve', revision: proposal.revision, reason: 'Apply immediately',
      });
    }
    const { registerResultValidator } = await import('../../server/constraints/enforce.ts');
    const validator = 'revocation-measurement';
    registerResultValidator(validator, ({ output }) => ({
      mass: { value: Number(output.toString().trim().split(',').at(-1)), unit: 'g' },
    }));
    await activate({ type: 'quantity', field: 'mass', from: { source: 'result', validator },
      comparison: 'max', limit: { value: 3, unit: 'kg' } });
    cancelled.length = 0;
    const bytes = Buffer.from('x,y\n1,3001\n');
    executor.submit = async () => ({
      status: 'succeeded', content: { byte_size: bytes.length, sha256: digest(bytes) }, bytes: [bytes],
    });
    const finished = await submit();
    assert.equal(await processRun(executor), true);
    assert.equal((await readRun(editor, finished.id)).error_code, 'constraint_violation');

    const remote = randomUUID();
    executor.submit = async () => ({ status: 'running', external_id: remote });
    const running = await submit();
    assert.equal(await processRun(executor), true);
    assert.equal((await readRun(editor, running.id)).stage, 'waiting_external');
    const queued = await submit();
    await activate({ type: 'forbid', operation: 'execute' });
    // Recreate the worker. Both queued and dispatched jobs now fail the
    // same check, but only the latter has a remote operation to stop.
    await processRun(executor);
    await stopRemote(running.id);
    await processRun(executor);
    const stopped = await readRun(editor, running.id);
    const blocked = await readRun(editor, queued.id);
    assert.equal(stopped.error_code, 'constraint_violation');
    assert.equal(stopped.submit_reservations, 1);
    assert.equal(blocked.error_code, 'constraint_violation');
    assert.equal(blocked.submit_reservations, 0);
    assert.deepEqual(cancelled, [[editor.id, project, running.id, remote]]);
    assert.deepEqual(foreign, []);
  });
});
