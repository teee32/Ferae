import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { capabilityProject } from '../contracts/capability-project.mjs';

test('a visual workflow cannot admit or release a child after the parent lease expires', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const sent = [];
  const binding = { tool: 'park.test', environment: 'isolated', version: '1' };
  const executor = {
    ...binding, enabled: () => true, idempotent: false,
    async lookup() { return { status: 'missing' }; },
    async cancel() {},
    async submit(request) {
      await request.authorize();
      sent.push(request.run_id);
      const bytes = Buffer.from('approved output');
      return {
        status: 'succeeded',
        content: { byte_size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
        bytes: (async function* () { yield bytes; })(),
      };
    },
  };
  const executors = [executor];
  const { db, owner, workspace, project, api, save } = await capabilityProject(t, { executors, executorWorker: false });
  const { transaction } = await import('../../server/db.ts');
  const { claimJob, checkpoint, heartbeat, assertJobAccess, finishJob } = await import('../../server/research/jobs.ts');
  const { runDiagram } = await import('../../server/research/workflows/visual/engine.ts');
  const { lockParent } = await import('../../server/research/workflows/visual/parent.ts');
  const { park } = await import('../../server/research/workflows/visual/control.ts');
  const { processRun } = await import('../../server/runs/executor.ts');
  const path = '/projects/' + project + '/visual-workflows';
  const control = (id, body) => api(owner, '/jobs/' + id + '/visual-workflow', body);
  async function launch(ops, bindings) {
    const nodes = ops.map((op, i) => ({ id: 'n' + (i + 1), op, x: 210 * i, y: 0 }));
    const edges = nodes.slice(1).map((node, i) => ({ source: nodes[i].id, target: node.id }));
    const template = await api(owner, path, { name: 'Lease test', visual: { nodes, edges, concurrency: 1 } }, 201);
    return api(owner, path + '/runs', { template_id: template.id, version: template.version, bindings },
      202, { 'idempotency-key': randomUUID() });
  }
  const execute = job => runDiagram(owner, job, {
    signal: AbortSignal.timeout(20_000),
    checkpoint: progress => checkpoint(job, progress),
    async assertActive() { await heartbeat(job); await assertJobAccess(owner, job); },
  }, executors);
  const children = async id => (await db.query(`SELECT id,status,available_at='infinity' AS held
    FROM research_jobs WHERE parent_workflow_id=$1`, [id])).rows;
  async function claim(id, previous) {
    const job = await claimJob('batch');
    assert.equal(job?.id, id);
    if (previous) {
      assert.notEqual(job.lease_owner, previous.lease_owner);
      assert.equal(job.attempts, previous.attempts + 1);
      const row = (await db.query(`SELECT status FROM research_job_attempts
        WHERE job_id=$1 AND lease_owner=$2`, [id, previous.lease_owner])).rows[0];
      assert.equal(row.status, 'lease_expired');
    }
    return job;
  }

  // Keep a deliberately shortened lease through engine checkpoints and
  // heartbeats. A new owner still receives the full lease on takeover.
  await db.query(`CREATE FUNCTION cap_lease() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.lease_owner=OLD.lease_owner THEN
        NEW.lease_until := least(OLD.lease_until,NEW.lease_until);
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER cap_lease BEFORE UPDATE OF lease_until ON research_jobs
      FOR EACH ROW EXECUTE FUNCTION cap_lease()`);

  // Block a known SQL statement in a separate session. First prove it has
  // reached the lock, then hold it through the *database* clock deadline.
  async function expireWhileBlocked(job, lock, key, statement, invoke, inspect) {
    const gate = await db.connect();
    let pending, error, settled = false;
    try {
      const { deadline } = (await db.query(`UPDATE research_jobs SET lease_until=clock_timestamp()+interval '2 seconds'
        WHERE id=$1 AND lease_owner=$2 RETURNING lease_until::text AS deadline`, [job.id, job.lease_owner])).rows[0];
      await gate.query('BEGIN');
      assert.equal((await gate.query(lock, [key])).rowCount, 1);
      pending = invoke().catch(reason => { error = reason; }).finally(() => { settled = true; });
      const signal = AbortSignal.timeout(10_000);
      while (!(await gate.query(`SELECT 1 FROM pg_stat_activity
          WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid)) AND strpos(query,$1)>0`, [statement])).rowCount) {
        if (settled) throw error ?? new Error('Worker did not wait on ' + statement);
        await gate.query('SELECT pg_stat_clear_snapshot()');
        await delay(15, undefined, { signal });
      }
      await inspect?.();
      await gate.query('SELECT pg_sleep(greatest(0,extract(epoch FROM $1::timestamptz-clock_timestamp())))', [deadline]);
    } finally {
      await gate.query('ROLLBACK');
      gate.release();
      await pending;
    }
    assert.equal(error?.code, 'job_cancelled', error?.message);
    // Reproduce the worker catch path. It must not close an abandoned job
    // or cancel a safely admitted child while handling the old owner's error.
    await finishJob(job, 'cancelled', null, error.code);
    const row = (await db.query(`SELECT j.status,j.lease_owner,a.finished_at FROM research_jobs j
      JOIN research_job_attempts a ON a.job_id=j.id AND a.attempt=j.attempts WHERE j.id=$1`, [job.id])).rows[0];
    assert.deepEqual(row, { status: 'running', lease_owner: job.lease_owner, finished_at: null });
  }

  await t.test('the locking read uses the clock after waiting, while the owner can still pause', async () => {
    const { id } = await launch([{ kind: 'input' }, { kind: 'report' }], [{ node: 'n1', kind: 'input', value: 4 }]);
    const job = await claim(id);
    await expireWhileBlocked(job, 'SELECT id FROM research_jobs WHERE id=$1 FOR UPDATE', id, 'FOR UPDATE',
      () => transaction(client => lockParent(client, job, owner.id, project)));
    assert.equal((await control(id, { action: 'pause' })).progress.stage, 'paused');
    assert.equal(await claimJob('batch'), null);
    await control(id, { action: 'resume' });
    assert.equal((await control(id, { action: 'pause' })).progress.stage, 'paused');
    await control(id, { action: 'resume' });
    await execute(await claim(id));
    assert.equal((await api(owner, '/jobs/' + id)).status, 'succeeded');
  });

  await t.test('a stalled admission rolls back, then a blocked park preserves one unreleased child for takeover', async () => {
    const file = await save(owner, 'sample', 'approved input');
    const base = '/projects/' + project;
    const rule = await api(owner, base + '/constraints', {
      title: 'Single dispatch', reason: 'Review each operation',
      rule: { scope: { kind: 'sample', tool: binding.tool }, check: { type: 'approval', mode: 'each' } },
    });
    await api(owner, base + '/constraints/' + rule.constraint_id + '/review',
      { action: 'approve', revision: 1, reason: 'Reviewed' });
    const { id } = await launch([{ kind: 'version' }, { kind: 'executor' }], [
      { node: 'n1', kind: 'version', version_id: file.id },
      { node: 'n2', kind: 'executor', ...binding, output_kind: 'sample' },
    ]);
    const preview = await claim(id);
    await expireWhileBlocked(preview, 'SELECT id FROM projects WHERE id=$1 FOR NO KEY UPDATE',
      project, 'FROM projects WHERE id=$1 FOR SHARE', () => execute(preview));
    assert.notEqual((await api(owner, '/jobs/' + id)).progress.stage, 'waiting_approval');
    await execute(await claim(id, preview));
    const { progress } = await api(owner, '/jobs/' + id);
    assert.equal(progress.stage, 'waiting_approval');
    const decision = { node: progress.node, operation_hash: progress.operation_hash };
    const requested = await control(id, { ...decision, action: 'request_approval' });
    const approval_id = requested.progress.preview.execution_approval.request_id;
    await api(owner, base + '/run-approvals/' + approval_id + '/review', {
      action: 'approve', reason: 'Once only', max_runs: 1, expires_at: new Date(Date.now() + 600_000).toISOString(),
    });
    await control(id, { ...decision, action: 'approve', approval_id });
    const uses = async () => (await api(owner, base + '/run-approvals?id=' + approval_id)).items[0].used_runs;

    const admission = await claim(id);
    await expireWhileBlocked(admission, "SELECT id FROM workflow_decisions WHERE job_id=$1 AND action='approve' FOR UPDATE",
      id, 'UPDATE workflow_decisions', () => execute(admission));
    assert.deepEqual(await children(id), []);
    assert.equal(await uses(), 0);
    assert.equal((await db.query('SELECT child_id FROM workflow_decisions WHERE job_id=$1', [id])).rows[0].child_id, null);

    const closing = await claim(id, admission);
    let child;
    await expireWhileBlocked(closing, 'SELECT id FROM research_job_attempts WHERE job_id=$1 AND finished_at IS NULL FOR UPDATE',
      id, 'UPDATE research_job_attempts', () => execute(closing), async () => {
        const jobs = await children(id);
        assert.equal(jobs.length, 1);
        child = jobs[0].id;
        assert.deepEqual(jobs, [{ id: child, status: 'queued', held: true }]);
        assert.equal(await processRun(executor), false);
      });
    assert.deepEqual(await children(id), [{ id: child, status: 'queued', held: true }]);
    assert.equal((await db.query('SELECT child_id FROM workflow_decisions WHERE job_id=$1', [id])).rows[0].child_id, child);
    assert.equal(await processRun(executor), false);

    const releasing = await claim(id, closing);
    await expireWhileBlocked(releasing, 'SELECT id FROM research_jobs WHERE id=$1 FOR UPDATE',
      child, 'SET available_at=now()', () => execute(releasing));
    assert.deepEqual(await children(id), [{ id: child, status: 'queued', held: true }]);
    assert.equal(await uses(), 1);
    assert.deepEqual(sent, []);

    const current = await claim(id, releasing);
    await assert.rejects(park(releasing, { stage: 'waiting_job', node: 'n2', child, status: 'queued' }),
      { code: 'job_cancelled' });
    await execute(current);
    assert.deepEqual(await children(id), [{ id: child, status: 'queued', held: false }]);
    assert.equal((await api(owner, '/jobs/' + id)).progress.child, child);
    assert.equal(await processRun(executor), true);
    assert.equal(await processRun(executor), false);
    assert.deepEqual(sent, [child]);
    assert.equal(await uses(), 1);
    assert.equal((await api(owner, '/jobs/' + child)).status, 'succeeded');
    await db.query('UPDATE research_jobs SET available_at=clock_timestamp() WHERE id=$1', [id]);
    await execute(await claim(id));
    assert.equal((await api(owner, '/jobs/' + id)).status, 'succeeded');
    assert.equal((await children(id)).length, 1);
  });

  await t.test('a research child and its review commit only for a live parent', async () => {
    // Minimal pinned fixture for admission only. No model server or execution
    // grant is configured. The test cancels the child before any model work.
    const vault = randomUUID(), provider = randomUUID(), revision = randomUUID();
    await db.query("INSERT INTO vaults(id,workspace_id,owner_id,name,scope) VALUES($1,$2,$3,'Lease','personal')",
      [vault, workspace, owner.id]);
    await db.query(`INSERT INTO provider_profiles(id,workspace_id,owner_id,vault_id,name,scope)
      VALUES($1,$2,$3,$4,'Offline','personal')`, [provider, workspace, owner.id, vault]);
    await db.query(`INSERT INTO provider_revisions(id,provider_id,protocol,base_url,model,purpose,secret)
      VALUES($1,$2,'openai','http://127.0.0.1/v1','fixture','chat','{}')`, [revision, provider]);
    await db.query('UPDATE provider_profiles SET current_revision_id=$2 WHERE id=$1', [provider, revision]);
    await api(owner, '/providers/' + provider + '/capabilities', { tools: true }, 200, {}, 'PUT');
    const document = randomUUID(), source = randomUUID(), hash = createHash('sha256').update('test').digest('hex');
    await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'Lease','markdown')",
      [document, workspace, owner.id]);
    await db.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status)
      VALUES($1,$2,$3,'lease.md','text/markdown','fixture-only',4,'ready')`, [source, document, hash]);
    await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1', [document, source]);
    await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project, document]);
    await db.query(`INSERT INTO document_indexes(revision_id,parser_version,fingerprint,block_count)
      VALUES($1,'fixture',$2,1)`, [source, hash]);
    const { id } = await launch([{ kind: 'file' }, { kind: 'agent' }], [
      { node: 'n1', kind: 'file', document_id: document, revision_id: source },
      { node: 'n2', kind: 'agent', provider_id: provider, question: 'Review the evidence', model_calls: 1 },
    ]);
    await execute(await claim(id));
    const { progress } = await api(owner, '/jobs/' + id);
    assert.equal(progress.stage, 'waiting_approval');
    await control(id, { action: 'approve', node: progress.node, operation_hash: progress.operation_hash });
    const admission = await claim(id);
    await expireWhileBlocked(admission, "SELECT id FROM workflow_decisions WHERE job_id=$1 AND action='approve' FOR UPDATE",
      id, 'UPDATE workflow_decisions', () => execute(admission));
    assert.deepEqual(await children(id), []);
    await execute(await claim(id, admission));
    const { child_id } = (await db.query('SELECT child_id FROM workflow_decisions WHERE job_id=$1', [id])).rows[0];
    assert.ok(child_id);
    assert.deepEqual(await children(id), [{ id: child_id, status: 'queued', held: false }]);
    await api(owner, '/jobs/' + id + '/cancel', {});
    assert.equal((await api(owner, '/jobs/' + child_id)).status, 'cancelled');
  });
});
