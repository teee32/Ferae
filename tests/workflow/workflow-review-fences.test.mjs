import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { capabilityProject } from '../contracts/capability-project.mjs';

test(
  'a workflow confirmation stays attached to its child during queue waits and membership changes',
  {
    skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
  },
  async (t) => {
    let sends = 0;
    let available = true;
    let beforeReturn;
    let beforeSend;
    const binding = { tool: 'review.test', environment: 'isolated', version: '1' };
    const executor = {
      ...binding,
      enabled: () => available,
      idempotent: false,
      lookup: async () => ({ status: 'missing' }),
      async submit(request) {
        if (beforeSend) await beforeSend(request);
        sends++;
        if (beforeReturn) {
          const { digest } = await import('../../server/research/text.ts');
          const bytes = Buffer.from('publication must be fenced');
          await beforeReturn();
          return {
            status: 'succeeded',
            content: { byte_size: bytes.length, sha256: digest(bytes) },
            bytes: (async function* () { yield bytes; })(),
          };
        }
        return { status: 'failed' };
      },
      async cancel() {},
    };
    const executors = [executor];
    // Only processRun below may consume this queue. Supplying executors to
    // the HTTP host would start its ordinary consumer before our test fence.
    const { db, editor, owner, project, api, save } = await capabilityProject(t);
    const { launchDiagram } = await import('../../server/research/workflows/visual/launch.ts');
    const { launch: contract } = await import('../../server/research/workflows/visual/definition.ts');
    const { startResearchWorker } = await import('../../server/research/worker.ts');
    const { processRun } = await import('../../server/runs/executor.ts');
    const base = '/projects/' + project,
      diagrams = base + '/visual-workflows';
    const file = await save(editor, 'sample', 'confirmed');
    const template = await api(
      editor,
      diagrams,
      {
        name: 'Reviewed sample',
        visual: {
          concurrency: 1,
          nodes: [
            { id: 'n1', op: { kind: 'version' }, x: 0, y: 0 },
            { id: 'n2', op: { kind: 'executor' }, x: 200, y: 0 },
          ],
          edges: [{ source: 'n1', target: 'n2' }],
        },
      },
      201,
    );
    const launch = () =>
      launchDiagram(
        editor,
        project,
        contract.parse({
          template_id: template.id,
          version: template.version,
          bindings: [
            { node: 'n1', kind: 'version', version_id: file.id },
            { node: 'n2', kind: 'executor', ...binding, output_kind: 'sample' },
          ],
        }),
        randomUUID(),
        executors,
      );
    const control = (id) => '/jobs/' + id + '/visual-workflow';
    async function advanceUntil(id, stage) {
      const stop = await startResearchWorker(executors);
      try {
        const signal = AbortSignal.timeout(20000);
        for (;;) {
          const { job, decisions } = await api(editor, control(id));
          if (job.progress.stage === stage || job.status === stage) return { progress: job.progress, decisions, job };
          assert.ok(!['succeeded', 'cancelled', 'failed'].includes(job.status), JSON.stringify(job.error_code));
          await delay(50, undefined, { signal });
        }
      } finally {
        await stop();
      }
    }
    async function approve(id) {
      const { progress } = await advanceUntil(id, 'waiting_approval');
      const confirmation = { action: 'approve', node: 'n2', operation_hash: progress.operation_hash };
      await api(editor, control(id), confirmation);
      return confirmation;
    }
    async function restore() {
      await db.query('DELETE FROM project_members WHERE user_id=$1 AND project_id=$2', [editor.id, project]);
      await db.query("INSERT INTO project_members(user_id,project_id,role) VALUES($1,$2,'editor')", [
        editor.id,
        project,
      ]);
    }
    async function blocked(child) {
      assert.equal(await processRun(executor), true);
      const row = await api(editor, '/jobs/' + child);
      assert.equal(row.status, 'failed');
      assert.equal(row.error_code, 'approval_changed');
      assert.equal(row.result, null);
      assert.equal(sends, 0);
    }

    await t.test(
      'withdraw before admission, restore, confirm anew, then withdraw during the queue wait',
      async () => {
        const { id } = await launch();
        const approval = await approve(id);
        await restore();
        const pending = await advanceUntil(id, 'waiting_approval');
        assert.ok(pending.decisions[0].revoked_at);
        assert.equal(pending.decisions[0].child_id, null);
        assert.equal(
          (await db.query('SELECT 1 FROM research_jobs WHERE parent_workflow_id=$1', [id])).rowCount,
          0,
        );
        assert.notEqual(pending.progress.operation_hash, approval.operation_hash);
        await api(editor, control(id), approval, 409);
        await api(editor, control(id), { ...approval, operation_hash: pending.progress.operation_hash });
        const waiting = await advanceUntil(id, 'waiting_job');
        assert.equal(waiting.decisions[0].child_id, waiting.progress.child);
        assert.equal(waiting.decisions[0].revoked_at, null);
        await restore();
        await blocked(waiting.progress.child);
      },
    );
    await t.test('the confirmation lifetime includes the executor queue', async () => {
      const { id } = await launch();
      await approve(id);
      const { progress } = await advanceUntil(id, 'waiting_job');
      await db.query(
        "UPDATE workflow_decisions SET created_at=clock_timestamp()-interval '16 minutes' WHERE job_id=$1",
        [id],
      );
      await blocked(progress.child);
    });
    await t.test('a failed admission cannot reuse an old decision after membership is restored', async () => {
      const { id } = await launch();
      await approve(id);
      available = false;
      try {
        await advanceUntil(id, 'failed');
      } finally {
        available = true;
      }
      await restore();
      await api(editor, '/jobs/' + id + '/retry', {});
      const pending = await advanceUntil(id, 'waiting_approval');
      assert.equal(pending.job.status, 'queued');
      assert.equal(pending.progress.node, 'n2');
      assert.equal(pending.decisions.length, 1);
      assert.equal((await db.query('SELECT 1 FROM research_jobs WHERE parent_workflow_id=$1', [id])).rowCount, 0);
      assert.equal(sends, 0);
      await api(editor, '/jobs/' + id + '/cancel', {});
    });
    await t.test('a retry must revisit an explicit review upstream of a separately permitted program', async () => {
      const plan = await api(editor, diagrams, {
        name: 'Review before running',
        visual: {
          concurrency: 1,
          nodes: [
            { id: 'n1', op: { kind: 'version' }, x: 0, y: 0 },
            { id: 'n2', op: { kind: 'approval', mode: 'manual' }, x: 200, y: 0 },
            { id: 'n3', op: { kind: 'executor' }, x: 400, y: 0 },
          ],
          edges: [{ source: 'n1', target: 'n2' }, { source: 'n2', target: 'n3' }],
        },
      }, 201);
      const path = base + '/run-approvals';
      const grant = await api(editor, path, { ...binding, kind: 'sample', input_version_ids: [file.id] });
      await api(owner, path + '/' + grant.id + '/review', {
        action: 'approve', reason: 'One bounded program', max_runs: 1,
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      });
      const { id } = await launchDiagram(editor, project, contract.parse({
        template_id: plan.id, version: plan.version,
        bindings: [
          { node: 'n1', kind: 'version', version_id: file.id },
          { node: 'n2', kind: 'approval', automatic: false },
          { node: 'n3', kind: 'executor', ...binding, output_kind: 'sample', approval_id: grant.id },
        ],
      }), randomUUID(), executors);
      const old = await approve(id);
      available = false;
      try {
        const failure = await advanceUntil(id, 'failed');
        assert.equal(failure.job.error_code, 'tool_unavailable');
      } finally {
        available = true;
      }
      assert.equal((await db.query(`SELECT 1 FROM task_steps WHERE job_id=$1
        AND tool='workflow.approval' AND status='succeeded'`, [id])).rowCount, 1);
      await api(editor, '/jobs/' + id + '/retry', {});
      const pending = await advanceUntil(id, 'waiting_approval');
      assert.equal(pending.progress.node, 'n2');
      assert.equal((await db.query('SELECT 1 FROM research_jobs WHERE parent_workflow_id=$1', [id])).rowCount, 0);
      assert.notEqual(old.operation_hash, pending.progress.operation_hash);
      await api(editor, control(id), old, 409);
      assert.equal((await db.query('SELECT used_runs FROM run_approvals WHERE id=$1', [grant.id])).rows[0].used_runs, 0);
      await api(editor, control(id), { action: 'approve', node: 'n2', operation_hash: pending.progress.operation_hash });
      const dispatched = await advanceUntil(id, 'waiting_job');
      assert.equal(dispatched.progress.node, 'n3');
      assert.equal((await db.query('SELECT used_runs FROM run_approvals WHERE id=$1', [grant.id])).rows[0].used_runs, 1);
      await api(editor, '/jobs/' + id + '/cancel', {});
    });
    await t.test('a changed project policy requires a fresh confirmation even before first dispatch', async () => {
      const { id } = await launch();
      await approve(id);
      const { progress } = await advanceUntil(id, 'waiting_job');
      const policy = await api(editor, base + '/constraints', {
        title: 'Only the current program',
        reason: 'new policy',
        rule: { scope: { tool: binding.tool }, check: { type: 'environment', values: [binding.environment] } },
      });
      await api(owner, base + '/constraints/' + policy.constraint_id + '/review', {
        revision: policy.revision,
        action: 'approve',
        reason: 'confirmed',
      });
      await blocked(progress.child);
    });
    await t.test('a conditional edge controls dispatch without becoming an input version or a grant', async () => {
      const { delegatedInputs } = await import('../../server/external/workflow-policy.ts');
      const visual = {
        concurrency: 1,
        nodes: [
          { id: 'n1', op: { kind: 'version' }, x: 0, y: 0 },
          { id: 'n2', op: { kind: 'executor' }, x: 400, y: 0 },
          { id: 'n3', op: { kind: 'input' }, x: 0, y: 200 },
          { id: 'n4', op: { kind: 'condition', cmp: 'gte' }, x: 200, y: 200 },
        ],
        edges: [
          { source: 'n1', target: 'n2' },
          { source: 'n3', target: 'n4' },
          { source: 'n4', target: 'n2', when: 'yes' },
        ],
      };
      const { layers } = await import('../../server/research/workflows/visual/definition.ts');
      assert.throws(() => layers({ ...visual, edges: visual.edges.slice(1) }), /输入数量/);
      assert.deepEqual(delegatedInputs(visual).get('n2'), ['n1']);
      const plan = await api(editor, diagrams, { name: 'Conditional', visual }, 201);
      const conditional = (value) => launchDiagram(
        editor,
        project,
        contract.parse({
          template_id: plan.id, version: plan.version,
          bindings: [
            { node: 'n1', kind: 'version', version_id: file.id },
            { node: 'n2', kind: 'executor', ...binding, output_kind: 'sample' },
            { node: 'n3', kind: 'input', value },
            { node: 'n4', kind: 'condition', threshold: 2 },
          ],
        }),
        randomUUID(),
        executors,
      );
      const skipped = await conditional(0);
      const done = await advanceUntil(skipped.id, 'succeeded');
      assert.equal(done.decisions.length, 0);
      const record = (await api(editor, '/jobs/' + skipped.id + '/steps')).items.find(s => s.pins.node === 'n2');
      assert.deepEqual(record.output, { skipped: true });
      assert.deepEqual(record.input.conditions, [{ source: 'n4', required: 'yes', observed: 'no' }]);
      const pending = await conditional(3);
      const { progress } = await advanceUntil(pending.id, 'waiting_approval');
      assert.deepEqual(progress.preview.conditions, [{ source: 'n4', required: 'yes', observed: 'yes' }]);
      assert.deepEqual(progress.preview.inputs.map(i => i.source), ['n1']);
      assert.equal((await db.query('SELECT 1 FROM research_jobs WHERE parent_workflow_id=ANY($1::uuid[])',
        [[skipped.id, pending.id]])).rowCount, 0);
      assert.equal(sends, 0);
      await api(editor, '/jobs/' + pending.id + '/cancel', {});
    });
    await t.test('a rejected publication branch retains the draft, without creating any shared artifact', async () => {
      const plan = await api(editor, diagrams, {
        name: 'Keep only a private draft',
        visual: {
          concurrency: 2,
          nodes: [
            { id: 'n1', op: { kind: 'version' }, x: 0, y: 0 },
            { id: 'n2', op: { kind: 'report' }, x: 200, y: 0 },
            { id: 'n3', op: { kind: 'publish' }, x: 400, y: 0 },
            { id: 'n4', op: { kind: 'input' }, x: 0, y: 200 },
            { id: 'n5', op: { kind: 'condition', cmp: 'gte' }, x: 200, y: 200 },
          ],
          edges: [
            { source: 'n1', target: 'n2' },
            { source: 'n2', target: 'n3' },
            { source: 'n4', target: 'n5' },
            { source: 'n5', target: 'n3', when: 'no' },
          ],
        },
      }, 201);
      const files = async () => (await db.query('SELECT 1 FROM work_artifacts WHERE project_id=$1', [project])).rowCount;
      const before = await files();
      const { id } = await api(editor, diagrams + '/runs', {
        template_id: plan.id, version: plan.version,
        bindings: [
          { node: 'n1', kind: 'version', version_id: file.id },
          { node: 'n4', kind: 'input', value: 3 },
          { node: 'n5', kind: 'condition', threshold: 2 },
        ],
      }, 202, { 'idempotency-key': randomUUID() });
      const done = await advanceUntil(id, 'succeeded');
      assert.equal(done.decisions.length, 0);
      const { items } = await api(editor, '/jobs/' + id + '/steps');
      assert.ok(items.find(s => s.pins.node === 'n2').output.report);
      assert.deepEqual(items.find(s => s.pins.node === 'n3').output, { skipped: true });
      assert.equal(await files(), before);
    });
    await t.test('children must have both current knowledge and a live grant when sending or publishing', async t => {
      const plan = await api(editor, diagrams, {
        name: 'A project procedure gates the run',
        visual: {
          concurrency: 1,
          nodes: [
            { id: 'n1', op: { kind: 'version' }, x: 0, y: 0 },
            { id: 'n2', op: { kind: 'executor' }, x: 400, y: 0 },
            { id: 'n3', op: { kind: 'knowledge', limit: 4 }, x: 0, y: 200 },
            { id: 'n4', op: { kind: 'condition', cmp: 'gte' }, x: 200, y: 200 },
          ],
          edges: [
            { source: 'n1', target: 'n2' },
            { source: 'n3', target: 'n4' },
            { source: 'n4', target: 'n2', when: 'yes' },
          ],
        },
      }, 201);
      const reviewed = await api(editor, base + '/run-approvals', {
        ...binding, kind: 'sample', input_version_ids: [file.id],
      });
      await api(owner, base + '/run-approvals/' + reviewed.id + '/review', {
        action: 'approve', reason: 'Record exact inputs', max_runs: 2,
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      });
      for (const during of [false, true]) {
        for (const automatic of [false, true]) {
          const knowledge = await api(editor, base + '/knowledge', {
            title: 'Alloy', content: 'Reviewed sample 6061', scope: 'materials',
          });
          const decide = action => api(owner, base + '/knowledge/' + knowledge.entry_id + '/review', {
            action, expected_version: 1,
          });
          await decide('approve');
          const { id } = await launchDiagram(editor, project, contract.parse({
            template_id: plan.id, version: plan.version,
            bindings: [
              { node: 'n1', kind: 'version', version_id: file.id },
              { node: 'n2', kind: 'executor', ...binding, output_kind: 'sample',
                ...(automatic && { approval_id: reviewed.id }) },
              { node: 'n3', kind: 'knowledge', q: '6061', scope: 'materials' },
              { node: 'n4', kind: 'condition', threshold: 1 },
            ],
          }), randomUUID(), executors);
          if (!automatic) await approve(id);
          const { progress } = await advanceUntil(id, 'waiting_job');
          const child = progress.child;
          if (during) beforeReturn = () => decide('archive');
          else await decide('archive');
          const previous = sends;
          try {
            assert.equal(await processRun(executor), true);
          } finally {
            beforeReturn = undefined;
          }
          assert.equal(sends - previous, during ? 1 : 0);
          const result = await api(editor, '/jobs/' + child);
          assert.equal(result.status, 'failed');
          assert.equal(result.error_code, 'knowledge_changed');
          assert.equal(result.result, null);
          assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [child])).rowCount, 0);
        }
      }
      async function gatedChild() {
        const knowledge = await api(editor, base + '/knowledge', {
          title: 'Alloy', content: 'Reviewed sample 6061', scope: 'materials',
        });
        await api(owner, base + '/knowledge/' + knowledge.entry_id + '/review', {
          action: 'approve', expected_version: 1,
        });
        const grant = await api(editor, base + '/run-approvals', {
          ...binding, kind: 'sample', input_version_ids: [file.id],
        });
        await api(owner, base + '/run-approvals/' + grant.id + '/review', {
          action: 'approve', reason: 'Record exact inputs', max_runs: 1,
          expires_at: new Date(Date.now() + 600_000).toISOString(),
        });
        const { id } = await launchDiagram(editor, project, contract.parse({
          template_id: plan.id, version: plan.version,
          bindings: [
            { node: 'n1', kind: 'version', version_id: file.id },
            { node: 'n2', kind: 'executor', ...binding, output_kind: 'sample', approval_id: grant.id },
            { node: 'n3', kind: 'knowledge', q: '6061', scope: 'materials' },
            { node: 'n4', kind: 'condition', threshold: 1 },
          ],
        }), randomUUID(), executors);
        const { progress } = await advanceUntil(id, 'waiting_job');
        return { id, progress, grant, knowledge };
      }

      await t.test('an approval expiring while the final send waits for a knowledge lock prevents dispatch', async () => {
        const { progress, grant, knowledge } = await gatedChild();
        const previous = sends;
        let waited = false;
        beforeSend = async request => {
          const blocker = await db.connect();
          let result;
          try {
            await blocker.query('BEGIN');
            await blocker.query('SELECT 1 FROM knowledge_entries WHERE id=$1 FOR UPDATE', [knowledge.entry_id]);
            await db.query("UPDATE run_approvals SET expires_at=clock_timestamp()+interval '3 seconds' WHERE id=$1", [grant.id]);
            result = request.authorize().then(() => null, error => error);
            const signal = AbortSignal.timeout(5_000);
            while (!(await blocker.query(`SELECT 1 FROM pg_stat_activity
              WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid)) AND query LIKE '%FOR SHARE OF e,r%'`)).rowCount) {
              await blocker.query('SELECT pg_stat_clear_snapshot()');
              await delay(20, undefined, { signal });
            }
            waited = true;
            await blocker.query(`SELECT pg_sleep(greatest(0,extract(epoch FROM expires_at-clock_timestamp())))
              FROM run_approvals WHERE id=$1`, [grant.id]);
          } finally {
            await blocker.query('ROLLBACK');
            blocker.release();
          }
          const denied = await result;
          if (denied) throw denied;
        };
        try {
          assert.equal(await processRun(executor), true);
        } finally {
          beforeSend = undefined;
        }
        assert.equal(waited, true);
        assert.equal(sends, previous);
        const result = await api(editor, '/jobs/' + progress.child);
        assert.equal(result.status, 'failed');
        assert.equal(result.error_code, 'approval_required');
        assert.equal(result.result, null);
      });

      for (const [stage, lock] of [['executing', 'knowledge'], ['publishing', 'knowledge'], ['publishing', 'attempt']]) {
        await t.test('a lease expiring behind the ' + lock + ' lock stops ' + stage, async () => {
          const { id, progress, knowledge } = await gatedChild();
          const child = progress.child;
          // Only this disposable schema has a shortened lease. Keep its
          // deadline fixed across heartbeats while the real writer waits.
          await db.query(`CREATE FUNCTION cap_lease() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              IF NEW.status='running' AND NEW.progress->>'stage'=TG_ARGV[0] THEN
                NEW.lease_until := least(NEW.lease_until, OLD.lease_until, clock_timestamp()+interval '3 seconds');
              END IF;
              RETURN NEW;
            END $$;
            CREATE TRIGGER cap_lease BEFORE UPDATE OF lease_until ON research_jobs
              FOR EACH ROW EXECUTE FUNCTION cap_lease('${stage}')`);
          const blocker = await db.connect();
          const previous = sends;
          let run;
          try {
            await blocker.query('BEGIN');
            async function lockEntry() {
              const row = lock === 'knowledge'
                ? await blocker.query('SELECT 1 FROM knowledge_entries WHERE id=$1 FOR UPDATE', [knowledge.entry_id])
                : await blocker.query(`SELECT 1 FROM research_job_attempts WHERE job_id=$1
                    AND finished_at IS NULL FOR NO KEY UPDATE`, [child]);
              assert.equal(row.rowCount, 1);
            }
            if (stage === 'executing') {
              beforeSend = async request => { await lockEntry(); await request.authorize(); };
            } else {
              beforeReturn = lockEntry;
            }
            run = processRun(executor);
            const signal = AbortSignal.timeout(10_000);
            while (!(await blocker.query(`SELECT 1 FROM pg_locks
              WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount) {
              await delay(20, undefined, { signal });
            }
            const snapshot = (await blocker.query('SELECT progress FROM research_jobs WHERE id=$1', [child])).rows[0];
            assert.equal(snapshot.progress.stage, stage);
            await blocker.query(`SELECT pg_sleep(greatest(0,extract(epoch FROM lease_until-clock_timestamp())))
              FROM research_jobs WHERE id=$1`, [child]);
          } finally {
            await blocker.query('ROLLBACK');
            blocker.release();
            beforeSend = beforeReturn = undefined;
            if (run) assert.equal(await run, true);
            await db.query('DROP TRIGGER cap_lease ON research_jobs; DROP FUNCTION cap_lease()');
          }
          assert.equal(sends - previous, stage === 'executing' ? 0 : 1);
          const stale = (await db.query(`SELECT status, result, lease_until<=clock_timestamp() AS expired
            FROM research_jobs WHERE id=$1`, [child])).rows[0];
          assert.deepEqual(stale, { status: 'running', result: null, expired: true });
          assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1 AND sealed_at IS NOT NULL', [child])).rowCount, 0);
          await api(editor, '/jobs/' + id + '/cancel', {});
        });
      }
    });
    await t.test('a dispatched child still depends on a CSV used only as an earlier condition', async t => {
      const { writeFile, mkdtemp, rm } = await import('node:fs/promises');
      const { resolve } = await import('node:path');
      const { tmpdir } = await import('node:os');
      const { digest } = await import('../../server/research/text.ts');
      const dir = await mkdtemp(resolve(tmpdir(), 'workflow-condition-'));
      t.after(() => rm(dir, { force: true, recursive: true }));
      const path = resolve(dir, 'gate.csv');
      const bytes = Buffer.from('value\n2\n');
      await writeFile(path, bytes);
      const plan = await api(editor, diagrams, {
        name: 'Conditional program',
        visual: {
          concurrency: 1,
          nodes: [
            { id: 'n1', op: { kind: 'version' }, x: 0, y: 0 },
            { id: 'n2', op: { kind: 'executor' }, x: 600, y: 0 },
            { id: 'n3', op: { kind: 'file' }, x: 0, y: 200 },
            { id: 'n4', op: { kind: 'csv', tool: 'sum' }, x: 200, y: 200 },
            { id: 'n5', op: { kind: 'condition', cmp: 'gte' }, x: 400, y: 200 },
          ],
          edges: [
            { source: 'n1', target: 'n2' },
            { source: 'n3', target: 'n4' },
            { source: 'n4', target: 'n5' },
            { source: 'n5', target: 'n2', when: 'yes' },
          ],
        },
      }, 201);
      for (const stage of ['dispatch', 'return', 'allowed']) {
        await t.test(stage, async () => {
          const sub = randomUUID(), doc = randomUUID(), revision = randomUUID();
          await db.query(`INSERT INTO projects(id,workspace_id,owner_id,parent_id,title,visibility)
            VALUES($1,$2,$3,$4,'Condition','private')`, [sub, owner.workspace_id, owner.id, project]);
          await db.query("INSERT INTO project_members(user_id,project_id,role) VALUES($1,$2,'viewer')", [editor.id,sub]);
          await db.query(`INSERT INTO documents(id,workspace_id,owner_id,title,format)
            VALUES($1,$2,$3,'Gate','csv')`, [doc,owner.workspace_id,owner.id]);
          await db.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status)
            VALUES($1,$2,$3,'gate.csv','text/csv',$4,$5,'ready')`, [revision,doc,digest(bytes),path,bytes.length]);
          await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1', [doc,revision]);
          await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [sub,doc]);
          const { id } = await launchDiagram(editor, project, contract.parse({
            template_id: plan.id, version: plan.version,
            bindings: [
              { node: 'n1', kind: 'version', version_id: file.id },
              { node: 'n2', kind: 'executor', ...binding, output_kind: 'sample' },
              { node: 'n3', kind: 'file', document_id: doc, revision_id: revision },
              { node: 'n4', kind: 'csv', column: 'value' },
              { node: 'n5', kind: 'condition', threshold: 1 },
            ],
          }), randomUUID(), executors);
          await approve(id);
          const { progress: { child } } = await advanceUntil(id, 'waiting_job');
          if (stage === 'dispatch') {
            await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [sub,editor.id]);
          }
          beforeReturn = async () => {
            if (stage === 'return') await db.query(
              'DELETE FROM project_documents WHERE project_id=$1 AND document_id=$2', [sub,doc]);
          };
          const previous = sends;
          try {
            assert.equal(await processRun(executor), true);
          } finally {
            beforeReturn = undefined;
          }
          assert.equal(sends - previous, stage === 'dispatch' ? 0 : 1);
          const state = (await db.query('SELECT status,result,error_code FROM research_jobs WHERE id=$1', [child])).rows[0];
          if (stage === 'allowed') {
            assert.equal(state.status, 'succeeded', JSON.stringify(state));
            assert.ok(state.result.version_id);
          } else {
            assert.deepEqual(state, { status: 'failed', result: null, error_code: 'access_changed' });
            assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [child])).rowCount, 0);
          }
        });
      }
    });
    await t.test('membership withdrawal cancels the child even when its executor notices before the parent', async () => {
      const { id } = await launch();
      await approve(id);
      const { progress } = await advanceUntil(id, 'waiting_job');
      // The parent worker is stopped. Its next poll cannot hide the result
      // of the executor's own authorization check.
      beforeReturn = () => db.query('DELETE FROM project_members WHERE user_id=$1 AND project_id=$2', [editor.id, project]);
      try {
        assert.equal(await processRun(executor), true);
        const child = (await db.query(`SELECT status, cancel_requested, result, lease_owner
          FROM research_jobs WHERE id=$1`, [progress.child])).rows[0];
        assert.deepEqual(child, { status: 'cancelled', cancel_requested: true, result: null, lease_owner: null });
        const attempts = await db.query('SELECT status,error_code FROM research_job_attempts WHERE job_id=$1', [progress.child]);
        assert.deepEqual(attempts.rows, [{ status: 'cancelled', error_code: 'job_cancelled' }]);
        assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [progress.child])).rowCount, 0);
        await api(editor, control(id), undefined, 404);
      } finally {
        beforeReturn = undefined;
        await restore();
      }
    });
  },
);
