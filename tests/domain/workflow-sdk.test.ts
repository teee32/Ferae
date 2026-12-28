import assert from 'node:assert/strict';
import test from 'node:test';
import { connectReading } from '../../domain-sdk/reading.js';
import { inspect, reviewCalculation } from '../../examples/visual-workflow/run.js';
import { fixture } from './database.js';

test(
  'domain SDK resumes the same pending job and transfers only reviewed workflow structure',
  {
    skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
  },
  async (t) => {
    const { app, owner, login } = await fixture(t);
    const api = (await app.listen({ host: '127.0.0.1', port: 0 })) + '/api/v1';
    async function createProject(title: string) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers: owner,
        payload: { title },
      });
      assert.equal(response.statusCode, 201, response.body);
      return response.json().id as string;
    }
    const project_id = await createProject('Workflow demonstration');
    const target = await createProject('Second project');
    const session = (id: string) => connectReading({ project_id: id, api, headers: owner });
    const client = session(project_id);
    const job = await reviewCalculation(client, 3, 10);
    const { startResearchWorker } = await import('../../server/research/worker.js');
    const stop = await startResearchWorker();
    try {
      const pending = await inspect(client, job.id, AbortSignal.timeout(30_000));
      assert.equal(pending.progress?.stage, 'waiting_approval');
      assert.ok(pending.user_id);
      const resumed = connectReading({ project_id, api, headers: await login(pending.user_id) });
      await assert.rejects(session(target).workflows.status(job.id), { status: 404 });
      assert.throws(() => session(target).workflows.pendingApproval(pending), { status: 404 });
      const review = resumed.workflows.pendingApproval(pending);
      assert.ok(review);
      const { node, operation_hash } = review;
      assert.equal(review.preview.op.kind, 'approval');
      assert.equal(review.preview.inputs[0].output.value, 9);
      assert.equal(review.event_cursor, pending.event_cursor);
      await assert.rejects(session(target).workflows.approve(review), { status: 404 });
      assert.equal(node, 'n4');
      assert.ok(typeof operation_hash === 'string');
      await resumed.workflows.approve(review);
      const done = await inspect(resumed, job.id, AbortSignal.timeout(30_000));
      assert.equal(done.status, 'succeeded');
      assert.equal(resumed.workflows.pendingApproval(done), undefined);
      await assert.rejects(resumed.workflows.approve(review), { status: 409, code: 'workflow_changed' });
      assert.match(JSON.stringify((await resumed.workflows.steps(job.id)).items.at(-1)?.output), /9/);
      const method = await resumed.memory.propose({
        title: '复核顺序',
        method: '先核对数值，再审阅报告',
        source_job_id: job.id,
      });
      assert.equal(method.state, 'proposed');
      await assert.rejects(
        resumed.memory.template(method.id, {
          target_project_id: target,
          version: method.version,
          name: '复核',
        }),
        { status: 400 },
      );
      const accepted = await resumed.memory.change(method.id, { action: 'adopt', version: method.version });
      const template = await resumed.memory.template(accepted.id, {
        target_project_id: target,
        version: accepted.version,
        name: '复核',
      });
      assert.deepEqual(await session(target).workflows.read(template.id, template.version), template);
      assert.ok(!JSON.stringify(template).includes('threshold'));
      assert.equal(template.visual.nodes[3].op.kind, 'approval');
      assert.equal((await resumed.memory.list()).items.length, 1);
      await resumed.memory.change(accepted.id, { action: 'delete', version: accepted.version });
      assert.deepEqual((await resumed.memory.list()).items, []);
      const pendingCancel = await reviewCalculation(resumed, 2, 10);
      await resumed.workflows.cancel(pendingCancel.id);
      assert.equal((await inspect(resumed, pendingCancel.id, AbortSignal.timeout(30_000))).status, 'cancelled');
    } finally {
      await stop();
    }
  },
);
