import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import type { Claim } from '../../server/platform/orchestration/scheduler.js';
import type { AgentGroup, AgentRequest } from '../../server/platform/orchestration/types.js';
import { capabilityProject } from '../contracts/capability-project.mjs';
import { until } from './platform-client.js';

test('Agent dispatch and completion recheck the database clock after lock waits', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 90_000,
}, async t => {
  const { api, db, editor, owner, project, save } = await capabilityProject(t, { agentWorker: false });
  const { readingHost } = await import('../../server/platform/reading.js');
  const { claimTasks, markDispatch, releaseClaim, renew } = await import('../../server/platform/orchestration/scheduler.js');
  const { succeed, fail, defer } = await import('../../server/platform/orchestration/settlement.js');
  const { processAgentTask } = await import('../../server/platform/orchestration/worker.js');
  const host = readingHost([]);
  const base = '/projects/' + project;
  const grants = base + '/run-approvals';
  const csv = await save(editor, 'csv', 'day,reading\n1,2\n2,4\n');
  const stats = { kind: 'tool', goal: 'Compute statistics', tool: 'csv.stats', input_version_ids: [csv.id] };
  async function issue(): Promise<string> {
    const { id } = await api(editor, grants, {
      tool: stats.tool, version: '1', environment: 'local', input_version_ids: [csv.id], kind: 'json',
      agent: { kind: 'builtin' },
    });
    await api(owner, grants + '/' + id + '/review', {
      action: 'approve', reason: 'One operation', expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    return id;
  }

  async function start(t: TestContext, tasks: object[]): Promise<AgentGroup> {
    const group = await api(editor, base + '/agent-groups', { goal: 'Measure readings', tasks },
      202, { 'idempotency-key': randomUUID() });
    t.after(async () => {
      const path = '/agent-groups/' + group.id;
      const current = await api(editor, path, undefined);
      if (['running', 'unknown', 'waiting_approval', 'paused'].includes(current.status))
        await api(editor, path + '/actions', { action: 'cancel', revision: current.revision });
    });
    return group;
  }

  async function state(group: AgentGroup) {
    return (await db.query(`SELECT j.status,j.lease_owner,j.lease_until,j.error_code,j.attempts,j.result,j.progress,t.phase,
        t.reservation,t.charged,t.submissions,t.checks,t.cancel_after,g.status AS group_status,g.event_cursor,
        (SELECT used_runs FROM run_approvals WHERE id=(t.spec->>'approval_id')::uuid) AS uses,
        (SELECT jsonb_agg(status ORDER BY attempt) FROM research_job_attempts WHERE job_id=j.id) AS attempts_log,
        (SELECT jsonb_agg(status ORDER BY seq) FROM task_steps WHERE job_id=j.id) AS steps,
        (SELECT count(*) FROM work_versions WHERE run_id=j.id) AS versions,
        (SELECT count(*) FROM agent_outputs WHERE job_id=j.id) AS outputs
      FROM agent_tasks t JOIN research_jobs j ON j.id=t.job_id JOIN agent_groups g ON g.id=t.group_id
      WHERE g.id=$1 ORDER BY t.ordinal`, [group.id])).rows;
  }

  // Block the actual production statement. Only release after observing both
  // the waiter and the expired deadline on the server that owns the lease.
  async function crossDeadline(group: AgentGroup, lock: string, id: string | undefined, run: () => Promise<unknown>,
    expiringApproval?: string) {
    const holder = await db.connect();
    let before: Awaited<ReturnType<typeof state>>;
    let outcome: Promise<unknown> | undefined;
    let error: unknown;
    try {
      await holder.query('BEGIN');
      if (id) assert.equal((await holder.query(lock, [id])).rowCount, 1);
      else await holder.query(lock);
      const target = expiringApproval ?? group.tasks[0].run_id;
      const expiry = expiringApproval ? 'expires_at' : 'lease_until';
      const table = expiringApproval ? 'run_approvals' : 'research_jobs';
      await db.query(`UPDATE ${table} SET ${expiry}=clock_timestamp()+interval '1 second' WHERE id=$1`, [target]);
      before = await state(group);
      let returned = false;
      outcome = run().then(() => null, error => error).finally(() => { returned = true; });
      const row = await until(async () => (await holder.query(`SELECT ${expiry}>clock_timestamp() AS live, EXISTS (
          SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
        ) AS waiting FROM ${table} WHERE id=$1`, [target])).rows[0], value => value.waiting || returned);
      assert.ok(row.waiting && row.live, 'operation must reach the lock before expiry');
      await until(async () => (await holder.query(`SELECT ${expiry}<=clock_timestamp() AS expired
        FROM ${table} WHERE id=$1`, [target])).rows[0].expired, value => value);
    } finally {
      try { await holder.query('ROLLBACK'); } finally { holder.release(); }
      error = await outcome;
    }
    assert.deepEqual(await state(group), before);
    assert.ok(error instanceof Error && 'code' in error);
    assert.equal(error.code, expiringApproval ? 'approval_required' : 'lease_lost');
  }

  const approvalLock = 'SELECT id FROM run_approvals WHERE id=$1 FOR UPDATE';
  const attemptLock = 'SELECT job_id FROM research_job_attempts WHERE job_id=$1 AND finished_at IS NULL FOR UPDATE';
  await t.test('a slow individual approval cannot consume a use or commit a dispatch after lease expiry', async t => {
    const approval_id = await issue();
    const group = await start(t, [{ ...stats, key: 'stats', approval_id }]);
    // Use the normal savepoint fallback to obtain an unprepared claim. The
    // individual dispatch then uses the real project grant and Reading host.
    const [claim] = (await claimTasks({ ...host, async authorize() { throw new Error('retry individually'); } }, 1))!;
    assert.equal(claim.prepared, undefined);
    await crossDeadline(group, approvalLock, approval_id, () => markDispatch(host, claim));
    assert.ok(await processAgentTask(host));
    const [done] = await state(group);
    assert.equal(done.status, 'succeeded');
    assert.equal(done.uses, 1);
    assert.equal(done.submissions, 1);
    assert.deepEqual(done.attempts_log, ['lease_expired', 'succeeded']);
  });

  await t.test('a later sibling cannot commit an earlier expired approval in a local batch', async t => {
    const first = await issue(), second = await issue();
    const group = await start(t, [
      { ...stats, key: 'first', approval_id: first }, { ...stats, key: 'second', approval_id: second },
    ]);
    await crossDeadline(group, approvalLock, second, () => claimTasks(host, 2), first);
    assert.ok(await processAgentTask(host));
    assert.ok(await processAgentTask(host));
    const [denied, done] = await state(group);
    assert.equal(denied.status, 'failed');
    assert.equal(denied.uses, 0);
    assert.equal(done.status, 'succeeded');
    assert.equal(done.uses, 1);
  });

  for (const limit of ['lease', 'approval']) {
    await t.test('progress blocked on an event cannot renew after ' + limit + ' expiry', async t => {
      const approval_id = limit === 'approval' ? await issue() : undefined;
      const group = await start(t, [{ ...stats, key: 'stats', approval_id }]);
      const [claim] = (await claimTasks(host, 1))!;
      await crossDeadline(group, 'LOCK TABLE agent_events IN SHARE MODE', undefined,
        () => renew(claim, host, 'running_tool'), approval_id);
    });
  }

  async function claimStats(t: TestContext) {
    const group = await start(t, [
      { ...stats, key: 'stats' }, { ...stats, key: 'next', depends_on: ['stats'] },
    ]);
    const [claim] = (await claimTasks(host, 1))!;
    assert.equal(claim.task.job_id, group.tasks[0].run_id);
    assert.ok(claim.prepared);
    return { group, claim };
  }

  await t.test('waiting to release a child rolls back sealed output, usage, events and the attempt', async t => {
    const { group, claim } = await claimStats(t);
    const request: AgentRequest = {
      task: claim.task.spec, pin: claim.task.pin, user: claim.prepared!, user_id: editor.id, project_id: project,
      run_id: claim.task.job_id, group_id: group.id, signal: new AbortController().signal, upstream: [], budget: claim.reservation,
      async assertActive() { await renew(claim, host); },
      async progress(stage) { await renew(claim, host, stage); },
    };
    const report = await host.execute(request);
    assert.equal(report.status, 'succeeded');
    assert.ok(report.output);
    await crossDeadline(group, 'SELECT job_id FROM agent_tasks WHERE job_id=$1 FOR UPDATE',
      group.tasks[1].run_id, () => succeed(host, claim, request, report));
    assert.ok(await processAgentTask(host));
    const [done, next] = await state(group);
    assert.equal(done.status, 'succeeded');
    assert.equal(done.submissions, 2);
    assert.equal(Number(done.versions), 1);
    assert.equal(next.phase, 'ready');
  });

  const transitions: Record<string, (claim: Claim) => Promise<void>> = {
    failed: claim => fail(claim, 'agent_failed', true),
    unknown: claim => defer(claim, 'unknown'),
    waiting_external: claim => defer(claim, 'waiting_external'),
    interrupted: releaseClaim,
  };
  for (const [name, transition] of Object.entries(transitions)) {
    await t.test(name + ' cannot settle an expired attempt after waiting for its row', async t => {
      const { group, claim } = await claimStats(t);
      await crossDeadline(group, attemptLock, claim.task.job_id, () => transition(claim));
    });
  }
});
