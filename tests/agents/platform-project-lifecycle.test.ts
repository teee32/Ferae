import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { AgentGroup, AgentHost } from '../../server/platform/orchestration/types.js';
import type { User } from '../../server/types.js';
import { fixture } from '../domain/database.js';
import { client, until } from './platform-client.js';

test('project deletion preserves active agent work and undelivered cancellation receipts', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { app, db, owner, member, workspace } = await fixture(t, { agentWorker: false });
  const { actOnGroup, createGroup, readGroup, startAgentWorker } = await import('../../server/platform/orchestration/index.js');
  const { processAgentTask } = await import('../../server/platform/orchestration/worker.js');
  const admin = client(app, owner), editor = client(app, member);
  const actor = (await db.query<User>("SELECT id,workspace_id,name,role FROM users WHERE role='member' AND workspace_id=$1", [workspace])).rows[0];
  const project = async () => (await admin.request('POST', 'projects', { title: 'Review', visibility: 'private' }, 201)).id as string;
  async function sharedProject() {
    const id = await project();
    const path = 'projects/' + id;
    await admin.request('POST', path + '/members', { user_id: actor.id, role: 'editor' });
    return { id, path };
  }
  const task = { key: 'compute', kind: 'tool', tool: 'research.report', goal: 'Private task' };
  const body = { goal: 'Member research', tasks: [{ ...task, approval: true }] };
  async function approval() {
    const { id, path } = await sharedProject();
    const headers = { 'idempotency-key': randomUUID() };
    const group: AgentGroup = await editor.request('POST', path + '/agent-groups', body, 202, headers);
    return { id, path, headers, group, route: 'agent-groups/' + group.id };
  }
  const blocked = async (path: string, group: AgentGroup) => {
    const response = await admin.request('DELETE', path, undefined, 409);
    assert.equal(response.error.code, 'PROJECT_HAS_AGENT_TASKS');
    for (const value of [actor.id, group.id, task.goal, body.goal])
      assert.equal(JSON.stringify(response).includes(value), false);
  };

  await t.test('only managers get a generic conflict, without the private group or its inputs', async () => {
    const { path, headers, group, route } = await approval();
    assert.equal(group.status, 'waiting_approval');
    await admin.request('GET', route, undefined, 404);
    await editor.request('DELETE', path, undefined, 403);
    await blocked(path, group);
    assert.deepEqual(await admin.request('DELETE', 'projects/' + (await project())), { deleted: true });
    assert.equal((await editor.request('POST', path + '/agent-groups', body, 202, headers)).id, group.id);
    const paused = await editor.request('POST', route + '/actions', { action: 'pause', revision: group.revision });
    assert.equal(paused.status, 'paused');
    await blocked(path, group);
    const stopped = await editor.request('POST', route + '/actions', { action: 'cancel', revision: paused.revision });
    assert.equal(stopped.status, 'cancelled');
    assert.deepEqual(await admin.request('DELETE', path), { deleted: true });
  });

  await t.test('a conflicting transition holds its group lock before locking the project', async () => {
    const { id, path, group, route } = await approval();
    const closed = await editor.request('POST', route + '/actions', { action: 'cancel', revision: group.revision });
    assert.equal(closed.status, 'cancelled');
    const writer = await db.connect();
    try {
      await writer.query('BEGIN');
      await writer.query('SELECT id FROM agent_groups WHERE id=$1 FOR UPDATE', [group.id]);
      await blocked(path, group);
      assert.equal((await writer.query('SELECT id FROM projects WHERE id=$1 FOR SHARE NOWAIT', [id])).rowCount, 1);
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
    }
    assert.deepEqual(await admin.request('DELETE', path), { deleted: true });
  });

  await t.test('an unknown receipt and a pending stop both prevent deletion until the worker delivers it', async () => {
    const { id, path } = await sharedProject();
    // The external executor is a test adapter. The scheduler, transactions,
    // worker and project endpoint are the production implementations.
    const dispatches: string[] = [], stops: string[] = [];
    const releaseStop = Promise.withResolvers<void>();
    const host: AgentHost = {
      async pin() { return { external: true, idempotent: false }; },
      async authorize() { /* fixed test grant */ },
      async execute(req) { dispatches.push(req.run_id); return { status: 'unknown' }; },
      async cancel(req) { stops.push(req.run_id); await releaseStop.promise; },
    };
    // Pause admission while it holds the project's shared lock. Ensure the
    // deleter really waits for it, then sees the new group after commit.
    const admitted = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const creating = createGroup({
      ...host,
      async authorize({ client }) {
        assert.ok(client);
        admitted.resolve((await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
        await release.promise;
      },
    }, actor, id, { ...body, tasks: [task] }, randomUUID());
    const pid = await Promise.race([admitted.promise, creating.then(() => assert.fail('Expected admission'))]);
    let returned = false;
    const deleting = app.inject({ method: 'DELETE', url: '/api/v1/' + path, headers: owner })
      .then(response => { returned = true; return response; });
    try {
      const waited = await until(async () => (await db.query(`SELECT EXISTS(
          SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))
        ) AS blocked`, [pid])).rows[0].blocked, waiting => waiting || returned);
      assert.ok(waited, 'expected deletion to wait for simultaneous admission');
    } finally { release.resolve(); }
    const [pending, response] = await Promise.all([creating, deleting]);
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().error.code, 'PROJECT_HAS_AGENT_TASKS');
    const run = pending.tasks[0].run_id;
    await blocked(path, pending);
    assert.equal(await processAgentTask(host), true);
    const lost = await readGroup(actor, pending.id, host);
    assert.equal(lost.status, 'unknown');
    await blocked(path, pending);
    const cancelled = await actOnGroup(host, actor, pending.id, { action: 'cancel', revision: lost.revision });
    assert.equal(cancelled.status, 'cancelled');
    const pendingStop = async () => (await db.query(
      'SELECT cancel_after IS NOT NULL AS pending FROM agent_tasks WHERE job_id=$1', [run])).rows[0].pending;
    assert.equal(await pendingStop(), true);
    await blocked(path, pending);
    const stop = startAgentWorker(host, { pollMs: 20, concurrency: 1 });
    try {
      await until(async () => stops.length, count => count > 0);
      await blocked(path, pending);
      releaseStop.resolve();
      await until(pendingStop, active => active === false);
      assert.deepEqual(stops, [run]);
      assert.deepEqual(dispatches, [run]);
    } finally {
      releaseStop.resolve();
      await stop();
    }
    assert.deepEqual(await admin.request('DELETE', path), { deleted: true });
    await admin.request('GET', path, undefined, 404);
    assert.equal((await db.query('SELECT 1 FROM agent_groups WHERE project_id=$1', [id])).rowCount, 0);
  });
});
