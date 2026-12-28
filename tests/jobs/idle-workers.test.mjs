import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { capabilityProject } from '../contracts/capability-project.mjs';

async function until(check) {
  const deadline = Date.now() + 15_000;
  do {
    if (await check()) return;
    await delay(25);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for the worker');
}

test('empty polls preserve queue and cancellation semantics', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 90_000,
}, async t => {
  const { db, owner, project, workspace } = await capabilityProject(t, { executors: [] });
  const { transaction } = await import('../../server/db.ts');
  const { mayHaveWork } = await import('../../server/scheduling/idle.ts');
  const { claimJob } = await import('../../server/research/jobs.ts');
  const { startResearchWorker } = await import('../../server/research/worker.ts');
  const { localQueues } = await import('../../server/research/availability.ts');
  const { startExecutors } = await import('../../server/runs/executor.ts');
  const { startAgentWorker } = await import('../../server/platform/orchestration/worker.ts');
  async function insert(queue, kind, payload = {}) {
    const id = randomUUID();
    await db.query(`INSERT INTO research_jobs(id,user_id,workspace_id,project_id,kind,queue,payload)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`, [id, owner.id, workspace, project, kind, queue, payload]);
    return id;
  }
  function observeIdle(t, queue) {
    const original = db.query.bind(db);
    let empty = false;
    t.mock.method(db, 'query', (sql, ...args) => {
      const result = original(sql, ...args);
      if (typeof sql !== 'string' || !sql.includes('AS possible') || (args[0]?.[0] ?? 'agent') !== queue) return result;
      return result.then(row => {
        if (row.rows[0]?.possible === false) empty = true;
        return row;
      });
    });
    return () => empty;
  }

  await t.test('only a definite absence allows skipping, including authorization waits and abandoned attempts', async () => {
    for (const queue of ['batch', 'interactive', 'external', 'agent']) assert.equal(await mayHaveWork(queue), false);
    for (const queue of ['batch', 'interactive']) {
      const id = await insert(queue, 'suggestions');
      await db.query("UPDATE research_jobs SET available_at=now()+interval '1 hour' WHERE id=$1", [id]);
      assert.equal(await mayHaveWork(queue), true);
      assert.equal(await claimJob(queue), null);
      await db.query("UPDATE research_jobs SET status='waiting_authorization',available_at=now() WHERE id=$1", [id]);
      assert.equal(await mayHaveWork(queue), true);
      assert.equal(await claimJob(queue), null);
      await db.query("UPDATE research_jobs SET status='queued' WHERE id=$1", [id]);
      const first = await claimJob(queue);
      assert.equal(first.id, id);
      assert.equal(await mayHaveWork(queue), true);
      assert.equal(await claimJob(queue), null);
      await db.query("UPDATE research_jobs SET lease_until=now()-interval '1 second' WHERE id=$1", [id]);
      assert.equal(await mayHaveWork(queue), true);
      const second = await claimJob(queue);
      assert.equal(second.id, id);
      assert.notEqual(second.lease_owner, first.lease_owner);
      assert.equal(second.attempts, 2);
      await db.query('DELETE FROM research_jobs WHERE id=$1', [id]);
      assert.equal(await mayHaveWork(queue), false);
    }
  });

  await t.test('a missed hint cannot suppress fallback to the ordinary checks', async t => {
    t.mock.method(db, 'query', async () => { throw new Error('probe failed'); });
    for (const queue of ['batch', 'interactive', 'external', 'agent']) assert.equal(await mayHaveWork(queue), true);
  });

  await t.test('a commit racing a negative batch result bypasses sleep and rechecks the actual queue', async t => {
    const changes = localQueues.batch;
    const original = db.query.bind(db);
    const wait = changes.wait.bind(changes);
    const release = Promise.withResolvers();
    let paused = false, raced = false, observed;
    t.mock.method(db, 'query', (sql, ...args) => {
      const result = original(sql, ...args);
      if (typeof sql !== 'string' || !sql.includes('AS possible') || args[0]?.[0] !== 'batch' || paused) return result;
      return result.then(async row => {
        if (row.rows[0].possible) return row;
        observed = changes.generation;
        paused = true;
        await release.promise;
        return row;
      });
    });
    t.mock.method(changes, 'wait', (generation, ...args) => {
      if (generation === observed && generation !== changes.generation) raced = true;
      return wait(generation, ...args);
    });
    const stop = await startResearchWorker();
    try {
      await until(() => paused);
      const id = await insert('batch', 'suggestions');
      changes.notify();
      release.resolve();
      // No model is configured. The durable attempt proves a real claim.
      await until(async () => (await db.query('SELECT 1 FROM research_job_attempts WHERE job_id=$1', [id])).rowCount);
      assert.equal(raced, true);
    } finally {
      release.resolve();
      await stop();
    }
  });

  await t.test('an idle executor sees a terminal cancellation with no queued jobs, then stops retrying', async t => {
    const tool = { tool: 'idle.test', version: '1', environment: 'local' };
    const id = await insert('external', 'external_run', tool);
    assert.equal(await mayHaveWork('external'), true);
    await db.query('INSERT INTO executor_runs(job_id,dispatched_at) VALUES ($1,now())', [id]);
    await db.query("UPDATE research_jobs SET status='cancelled',cancel_requested=true WHERE id=$1", [id]);
    await db.query("UPDATE executor_runs SET cancel_due_at=now()+interval '1 hour' WHERE job_id=$1", [id]);
    assert.equal(await mayHaveWork('external'), true);
    await db.query('UPDATE executor_runs SET cancel_due_at=NULL WHERE job_id=$1', [id]);
    const idle = observeIdle(t, 'external');
    const sent = [];
    const stop = startExecutors([{ ...tool, cancel: async handle => { sent.push(handle.run_id); } }]);
    try {
      await until(idle);
      assert.deepEqual(sent, []);
      await db.query('UPDATE executor_runs SET cancel_due_at=now() WHERE job_id=$1', [id]);
      await until(async () => !(await mayHaveWork('external')));
      assert.deepEqual(sent, [id]);
      const { rows } = await db.query('SELECT cancel_sent_at,cancel_due_at FROM executor_runs WHERE job_id=$1', [id]);
      assert.ok(rows[0].cancel_sent_at);
      assert.equal(rows[0].cancel_due_at, null);
    } finally { await stop(); }
  });

  await t.test('agent completion cannot hide a final stop receipt or a paused reconciliation', async t => {
    const group = randomUUID(), id = await insert('agent', 'agent_task');
    await db.query(`INSERT INTO agent_groups(id,user_id,project_id,goal,mode,max_concurrency,budget,request_key,request_hash)
      VALUES ($1,$2,$3,'probe','graph',1,'{}',$4,'request')`, [group, owner.id, project, randomUUID()]);
    for (const status of ['running', 'paused', 'unknown']) {
      await db.query('UPDATE agent_groups SET status=$2 WHERE id=$1', [group, status]);
      assert.equal(await mayHaveWork('agent'), true);
    }
    await transaction(async client => {
      await client.query("UPDATE agent_groups SET status='cancelled' WHERE id=$1", [group]);
      await client.query(`INSERT INTO agent_tasks(job_id,group_id,task_key,ordinal,spec,pin,budget,phase)
        VALUES ($1,$2,'only',0,'{}','{}','{}','cancelled')`, [id, group]);
      await client.query("UPDATE research_jobs SET status='cancelled',cancel_requested=true WHERE id=$1", [id]);
    });
    assert.equal(await mayHaveWork('agent'), false);
    const idle = observeIdle(t, 'agent');
    const sent = [];
    const stop = startAgentWorker({ cancel: async handle => { sent.push(handle.run_id); } }, { pollMs: 30 });
    try {
      await until(idle);
      await db.query('UPDATE agent_tasks SET cancel_after=now() WHERE job_id=$1', [id]);
      await until(async () => sent.length && !(await mayHaveWork('agent')));
      assert.deepEqual(sent, [id]);
    } finally { await stop(); }
  });
});
