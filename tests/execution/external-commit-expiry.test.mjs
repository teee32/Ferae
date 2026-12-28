import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { capabilityProject } from '../contracts/capability-project.mjs';

test('external cancellation and workflow admission cannot commit after the client expires', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  // No workers race these tests. Claim one real lease explicitly for each cancellation.
  const executors = [];
  const { api, app, db, owner, project, save } = await capabilityProject(t, { executors });
  const { claimJob } = await import('../../server/research/jobs.ts');
  const target = { tool: 'measure', version: '1', environment: randomUUID() };
  executors.push({ ...target, enabled: () => true });
  const base = '/projects/' + project;
  const issue = options => api(owner, base + '/external-clients', {
    label: 'Temporary delegate', expires_at: new Date(Date.now() + 3600000).toISOString(), ...options,
  }, 201);
  const graph = await api(owner, base + '/visual-workflows', {
    name: 'Check a value', visual: {
      concurrency: 1,
      nodes: [
        { id: 'n1', x: 0, y: 0, op: { kind: 'input' } },
        { id: 'n2', x: 200, y: 0, op: { kind: 'report' } },
      ],
      edges: [{ source: 'n1', target: 'n2' }],
    },
  }, 201);
  const pin = { template_id: graph.id, version: graph.version };
  const workflowClient = () => issue({ scopes: ['workflow.run', 'run.cancel'], workflows: [pin] });
  const plan = () => ({ ...pin, bindings: [{ node: 'n1', kind: 'input', value: 7 }], idempotency_key: randomUUID() });
  async function call({ token }, name, args) {
    return app.inject({
      method: 'POST', url: '/api/v1/external/call', headers: { authorization: 'Bearer ' + token },
      payload: { name, arguments: args },
    });
  }

  // Hold the actual write, not the grant check. Observe a conflicting backend
  // while the token is still live and release only after the database clock passes expiry.
  async function expireDuringWrite(actor, name, args, lock) {
    const blocker = await db.connect();
    let pending;
    const id = actor.client.id;
    try {
      await blocker.query('BEGIN');
      await lock(blocker);
      await db.query("UPDATE external_clients SET expires_at=clock_timestamp()+interval '3 seconds' WHERE id=$1", [id]);
      pending = call(actor, name, args);
      const signal = AbortSignal.timeout(5000);
      for (;;) {
        const waiting = await blocker.query(
          'SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))',
        );
        if (waiting.rowCount) break;
        await delay(15, undefined, { signal });
      }
      const { remaining } = (await blocker.query(
        'SELECT extract(epoch FROM expires_at-clock_timestamp())::float8 AS remaining FROM external_clients WHERE id=$1',
        [id],
      )).rows[0];
      assert.ok(remaining > 0, 'write must have reached the lock before expiry');
      await blocker.query('SELECT pg_sleep($1)', [remaining + 0.01]);
    } finally {
      try { await blocker.query('ROLLBACK'); } finally { blocker.release(); }
    }
    const response = await pending;
    assert.equal(response.statusCode, 403);
    assert.equal(response.json().error.code, 'external_denied');
    const events = await db.query(`SELECT status FROM external_audit
      WHERE client_id=$1 AND source='api' AND operation=$2 ORDER BY id`, [id, name]);
    assert.deepEqual(events.rows.map(e => e.status), ['started', 'external_denied']);
  }

  async function verifyCancellation(actor, name, args, queue) {
    const response = await call(actor, name, args);
    assert.equal(response.statusCode, 200, name);
    const { id } = response.json().result;
    const job = await claimJob(queue);
    assert.equal(job.id, id);
    await expireDuringWrite(actor, name === 'submit_run' ? 'cancel_run' : 'cancel_workflow', { run_id: id },
      async client => {
        const attempt = await client.query(
          'SELECT 1 FROM research_job_attempts WHERE job_id=$1 AND finished_at IS NULL FOR UPDATE', [id],
        );
        assert.equal(attempt.rowCount, 1);
      });
    const state = await db.query(`SELECT j.status,j.cancel_requested,j.lease_owner,a.finished_at
      FROM research_jobs j JOIN research_job_attempts a ON a.job_id=j.id AND a.attempt=j.attempts WHERE j.id=$1`, [id]);
    assert.deepEqual(state.rows[0], {
      status: 'running', cancel_requested: false, lease_owner: job.lease_owner, finished_at: null,
    });
  }

  await t.test('cancel_run rolls back both job and attempt', async () => {
    const file = await save(owner, 'csv', 'x,y\n1,2\n');
    const actor = await issue({
      scopes: ['run.submit', 'run.cancel'], tools: [target], version_ids: [file.id], output_kinds: ['csv'],
    });
    await verifyCancellation(actor, 'submit_run', {
      ...target, input_version_ids: [file.id], kind: 'csv', idempotency_key: randomUUID(),
    }, executors[0]);
  });

  await t.test('cancel_workflow preserves a running lease', async () => {
    await verifyCancellation(await workflowClient(), 'run_workflow', plan());
  });

  await t.test('run_workflow releases the request key and creates no job', async () => {
    const actor = await workflowClient();
    await expireDuringWrite(actor, 'run_workflow', plan(), client =>
      client.query('LOCK TABLE research_jobs IN SHARE MODE'));
    assert.equal((await db.query(
      "SELECT 1 FROM research_jobs WHERE payload->>'external_client_id'=$1", [actor.client.id],
    )).rowCount, 0);
  });
});
