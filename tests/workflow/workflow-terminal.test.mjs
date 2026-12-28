import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { setup } from '../execution/external-fixture.mjs';

test('the final workflow attempt cannot commit past an expiry during its last write', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { alice, base, grant, api, db } = await setup(t);
  const { claimJob, checkpoint, finishJob, heartbeat, assertJobAccess } = await import('../../server/research/jobs.ts');
  const { runDiagram } = await import('../../server/research/workflows/visual/engine.ts');
  const user = (await db.query('SELECT id,name,role,workspace_id FROM users WHERE id=$1', [alice.id])).rows[0];
  const path = base + '/visual-workflows';
  async function plan(...ops) {
    const nodes = ops.map((op, i) => ({ id: 'n' + (i + 1), op, x: 220 * i, y: 0 }));
    const edges = nodes.slice(1).map((n, i) => ({ source: nodes[i].id, target: n.id }));
    const row = await alice.post(path, { name: 'Checked timing', visual: { nodes, edges, concurrency: 1 } });
    return { template_id: row.id, version: row.version };
  }
  const inputs = [{ node: 'n1', kind: 'input', value: 4 }];
  const execute = job => runDiagram(user, job, {
    signal: AbortSignal.timeout(20_000),
    checkpoint: progress => checkpoint(job, progress),
    async assertActive() { await heartbeat(job); await assertJobAccess(user, job); },
  }, []);

  async function verify(id, sql, key, code) {
    const job = await claimJob();
    assert.equal(job.id, id);
    const gate = await db.connect();
    let done;
    try {
      await gate.query('BEGIN');
      const locked = await gate.query(`SELECT 1 FROM research_job_attempts
        WHERE job_id=$1 AND lease_owner=$2 AND finished_at IS NULL FOR NO KEY UPDATE`, [id, job.lease_owner]);
      assert.equal(locked.rowCount, 1);
      const { deadline } = (await db.query(sql, [key])).rows[0];
      done = execute(job).then(() => null, error => error);
      const signal = AbortSignal.timeout(10_000);
      while (!(await gate.query(`SELECT 1 FROM pg_stat_activity
        WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid)) AND query LIKE '%UPDATE research_job_attempts%'`)).rowCount) {
        await gate.query('SELECT pg_stat_clear_snapshot()');
        await delay(20, undefined, { signal });
      }
      await gate.query('SELECT pg_sleep(greatest(0,extract(epoch FROM $1::timestamptz-clock_timestamp())))', [deadline]);
    } finally {
      await gate.query('ROLLBACK');
      gate.release();
    }
    const error = await done;
    assert.equal(error?.code, code, error?.message);
    assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [id])).rowCount, 0);
    const row = (await db.query(`SELECT j.status,j.result,a.finished_at FROM research_jobs j
      JOIN research_job_attempts a ON a.job_id=j.id AND a.attempt=j.attempts WHERE j.id=$1`, [id])).rows[0];
    assert.deepEqual(row, { status: 'running', result: null, finished_at: null });
    await finishJob(job, 'failed', null, code);
    assert.equal((await db.query("SELECT 1 FROM job_outcomes WHERE job_id=$1 AND status='succeeded'", [id])).rowCount, 0);
  }

  await t.test('delegated permission expires after the final report is computed', async () => {
    const pin = await plan({ kind: 'input' }, { kind: 'report' });
    const delegation = await grant(alice, { scopes: ['workflow.run'], workflows: [pin] });
    const job = await api(delegation.token)('run_workflow', { ...pin, bindings: inputs, idempotency_key: randomUUID() });
    await verify(job.id, `UPDATE external_clients SET expires_at=clock_timestamp()+interval '3 seconds'
      WHERE id=$1 RETURNING expires_at::text AS deadline`, delegation.client.id, 'external_denied');
  });

  await t.test('the private report cannot accept knowledge that expires while closing the attempt', async () => {
    const proposal = await alice.post(base + '/knowledge', { title: 'Cooling', content: 'Confirmed thermal data', scope: 'test' });
    await alice.post(base + '/knowledge/' + proposal.entry_id + '/review', { action: 'approve', expected_version: 1 });
    const pin = await plan({ kind: 'knowledge', limit: 1 }, { kind: 'report' });
    const job = await alice.post(path + '/runs', {
      ...pin, bindings: [{ node: 'n1', kind: 'knowledge', scope: 'test', q: 'cooling' }],
    }, randomUUID());
    await verify(job.id, `UPDATE knowledge_revisions SET expires_at=clock_timestamp()+interval '3 seconds'
      WHERE entry_id=$1 RETURNING expires_at::text AS deadline`, proposal.entry_id, 'knowledge_changed');
  });

  await t.test('an expired publication decision rolls back the shared file and the success event', async () => {
    const pin = await plan({ kind: 'input' }, { kind: 'report' }, { kind: 'publish' });
    const { id } = await alice.post(path + '/runs', { ...pin, bindings: inputs }, randomUUID());
    const job = await claimJob();
    assert.equal(job.id, id);
    await execute(job);
    const { progress } = await alice.get('/jobs/' + id);
    assert.equal(progress.stage, 'waiting_approval');
    await alice.post('/jobs/' + id + '/visual-workflow', {
      action: 'approve', node: 'n3', operation_hash: progress.operation_hash,
    });
    await verify(id, `UPDATE workflow_decisions SET created_at=clock_timestamp()-interval '15 minutes'+interval '3 seconds'
      WHERE job_id=$1 AND action='approve' RETURNING (created_at+interval '15 minutes')::text AS deadline`,
    id, 'approval_changed');
    assert.equal((await db.query("SELECT 1 FROM work_artifacts WHERE kind='workflow-report'")).rowCount, 0);
  });

  await t.test('a lease that expires while recording success cannot publish an outcome', async () => {
    const pin = await plan({ kind: 'input' }, { kind: 'report' });
    const { id } = await alice.post(path + '/runs', { ...pin, bindings: inputs }, randomUUID());
    // Keep the test lease at its shortened deadline even if a checkpoint
    // renews it. This trigger exists only in the disposable test schema.
    await db.query(`CREATE FUNCTION keep_deadline() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.status='running' AND NEW.status='running' THEN
          NEW.lease_until := least(OLD.lease_until, NEW.lease_until);
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER keep_deadline BEFORE UPDATE OF lease_until ON research_jobs
        FOR EACH ROW EXECUTE FUNCTION keep_deadline()`);
    await verify(id, `UPDATE research_jobs SET lease_until=clock_timestamp()+interval '3 seconds'
      WHERE id=$1 RETURNING lease_until::text AS deadline`, id, 'job_cancelled');
    await alice.post('/jobs/' + id + '/cancel');
  });
});
