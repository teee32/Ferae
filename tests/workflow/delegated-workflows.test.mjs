import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { binding, setup } from '../execution/external-fixture.mjs';

const denied = { status: 403, code: 'external_denied' };
function line(...ops) {
  const nodes = ops.map((op, i) => ({ id: 'n' + (i + 1), x: 200 * i, y: 0, op }));
  const edges = nodes.slice(1).map((n, i) => ({ source: nodes[i].id, target: n.id }));
  return { nodes, edges, concurrency: 1 };
}

test(
  'MCP runs an immutable owner-selected workflow without inheriting private templates or effective grants',
  {
    skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
  },
  async (t) => {
    const { alice, bob, base, project, grant, api, connect, revoke, db } = await setup(t);
    const { startResearchWorker } = await import('../../server/research/worker.ts');
    const { projectExecutors } = await import('../../server/handoff/domains.ts');
    const stop = await startResearchWorker(projectExecutors());
    const visual = base + '/visual-workflows';
    const pin = (d) => ({ template_id: d.id, version: d.version });
    const make = (diagram) => alice.post(visual, { name: 'test flow', visual: diagram });
    const status = (id) => '/jobs/' + id + '/visual-workflow';
    async function wait(id, stage) {
      for (let i = 0; i < 200; i++) {
        const { job } = await alice.get(status(id));
        if (job.status === stage || job.progress.stage === stage) return job;
        assert.ok(
          !['failed', 'cancelled', 'succeeded'].includes(job.status),
          JSON.stringify([job.status, job.error_code, job.progress.stage]),
        );
        await delay(100);
      }
      assert.fail('Workflow did not reach ' + stage);
    }
    try {
      const privateTemplate = await make(line({ kind: 'knowledge', limit: 1 }, { kind: 'report' }));
      const deterministic = await make(
        line({ kind: 'input' }, { kind: 'tool', tool: 'square' }, { kind: 'report' }),
      );
      const review = await make(line({ kind: 'input' }, { kind: 'approval', mode: 'manual' }, { kind: 'report' }));
      const input = await alice.save({ project_id: project, kind: 'csv' }, Buffer.from('x,y\nA,2\nB,4'));
      const other = await alice.save({ project_id: project, kind: 'csv' }, Buffer.from('x,y\nA,4\nB,8'));
      const executor = await make(line({ kind: 'version' }, { kind: 'executor' }));
      const limited = { scopes: ['workflow.run'], workflows: [pin(deterministic)] };
      await assert.rejects(grant(bob, limited), denied);
      await assert.rejects(grant(alice, { ...limited, workflows: [pin(privateTemplate)] }), denied);
      await assert.rejects(grant(alice, { ...limited, workflows: [pin(executor)] }), denied);
      const a = await grant(alice, limited);
      const { sdk } = await connect(a.token);
      const names = (await sdk.listTools()).tools.map((t) => t.name);
      assert.ok(!names.includes('cancel_workflow') && !names.includes('submit_run'));
      const { items } = await api(a.token)('list_workflows');
      assert.deepEqual(
        items.map((d) => d.id),
        [deterministic.id],
      );
      const body = {
        ...pin(deterministic),
        bindings: [{ node: 'n1', kind: 'input', value: 6 }],
        idempotency_key: randomUUID(),
      };
      await alice.request(visual + '/' + deterministic.id, {
        method: 'PUT',
        data: {
          name: 'changed',
          version: 1,
          visual: line({ kind: 'input' }, { kind: 'tool', tool: 'abs' }, { kind: 'report' }),
        },
      });
      await assert.rejects(api(a.token)('run_workflow', { ...body, version: 2 }), denied);
      await assert.rejects(api(a.token)('run_workflow', { ...body, ...pin(privateTemplate) }), denied);
      await assert.rejects(
        api(a.token)('run_workflow', {
          ...body,
          bindings: [{ node: 'n1', kind: 'file', document_id: randomUUID(), revision_id: randomUUID() }],
        }),
        { status: 400 },
      );
      const response = await sdk.callTool({ name: 'run_workflow', arguments: body });
      assert.ok(!response.isError, response.content[0].text);
      const job = JSON.parse(response.content[0].text);
      assert.equal((await api(a.token)('run_workflow', body)).id, job.id);
      await wait(job.id, 'succeeded');
      const result = await api(a.token)('get_workflow', { run_id: job.id });
      assert.equal(result.version, 1);
      assert.equal(result.steps[1].value, 36);
      assert.match(result.steps[2].report, /36/);
      assert.ok(!('payload' in result));
      await assert.rejects(api(a.token)('cancel_workflow', { run_id: job.id }), denied);

      const options = {
        scopes: ['workflow.run', 'run.submit', 'run.read', 'run.cancel', 'file.read'],
        workflows: [pin(executor), pin(review)],
        tools: [binding],
        version_ids: [input.id],
        output_kinds: ['svg'],
      };
      // A newly produced file is outside the pinned whitelist, even if an
      // approval node forwards that file. Deny before the first side effect.
      const chain = await make(
        line(
          { kind: 'version' },
          { kind: 'executor' },
          { kind: 'approval', mode: 'manual' },
          { kind: 'executor' },
        ),
      );
      await assert.rejects(grant(alice, { ...options, workflows: [pin(chain)] }), denied);
      const b = await grant(alice, options);
      const invoke = api(b.token);
      await assert.rejects(invoke('get_workflow', { run_id: job.id }), denied);
      const request = (version) => ({
        ...pin(executor),
        idempotency_key: randomUUID(),
        bindings: [
          { node: 'n1', kind: 'version', version_id: version },
          { node: 'n2', kind: 'executor', ...binding, output_kind: 'svg' },
        ],
      });
      await assert.rejects(invoke('run_workflow', request(other.id)), denied);
      const pair = line({ kind: 'version' }, { kind: 'executor' }, { kind: 'executor' });
      pair.edges[1].source = 'n1';
      const parallel = await make(pair);
      const conditional = await make({
        ...pair,
        nodes: [
          ...pair.nodes,
          { id: 'n4', x: 0, y: 200, op: { kind: 'input' } },
          { id: 'n5', x: 200, y: 200, op: { kind: 'condition', cmp: 'gte' } },
        ],
        edges: [
          ...pair.edges, { source: 'n4', target: 'n5' },
          { source: 'n5', target: 'n2', when: 'yes' },
          { source: 'n5', target: 'n3', when: 'no' },
        ],
      });
      const restricted = await grant(alice, {
        ...options,
        workflows: [{ template_id: executor.id.toUpperCase(), version: executor.version }, pin(parallel), pin(conditional)],
        scopes: [...options.scopes, 'approval.request'],
      });
      const limitedCall = api(restricted.token);
      const authorized = request(input.id.toUpperCase());
      // Historical JSONB pins may retain the caller's original spelling.
      await db.query(`UPDATE external_clients
        SET workflows=jsonb_set(workflows,'{0,template_id}',to_jsonb($1::text)) WHERE id=$2`,
        [executor.id.toUpperCase(), restricted.client.id]);
      assert.ok((await limitedCall('list_workflows')).items.some(d => d.id === executor.id));
      const requiresApproval = { status: 403, code: 'approval_required' };
      await assert.rejects(limitedCall('run_workflow', authorized), requiresApproval);
      const permission = await limitedCall('request_approval', {
        ...binding,
        kind: 'svg',
        input_version_ids: [input.id],
      });
      authorized.bindings[1].approval_id = permission.id;
      await assert.rejects(limitedCall('run_workflow', authorized), requiresApproval);
      await alice.post(base + '/run-approvals/' + permission.id + '/review', {
        action: 'approve',
        max_runs: 1,
        reason: 'one chart only',
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      });
      await assert.rejects(
        limitedCall('run_workflow', {
          ...authorized,
          ...pin(parallel),
          bindings: [...authorized.bindings, { ...authorized.bindings[1], node: 'n3' }],
        }),
        requiresApproval,
      );
      assert.equal((await limitedCall('get_approval', { approval_id: permission.id })).used_runs, 0);
      const preapproved = await limitedCall('run_workflow', authorized);
      await wait(preapproved.id, 'succeeded');
      assert.equal((await limitedCall('run_workflow', authorized)).id, preapproved.id);
      assert.equal((await limitedCall('get_approval', { approval_id: permission.id })).used_runs, 1);
      await assert.rejects(
        limitedCall('run_workflow', {
          ...authorized,
          idempotency_key: randomUUID(),
        }),
        requiresApproval,
      );
      const singleArm = await limitedCall('request_approval', {
        ...binding, kind: 'svg', input_version_ids: [input.id],
      });
      await alice.post(base + '/run-approvals/' + singleArm.id + '/review', {
        action: 'approve', max_runs: 1, reason: 'Only one branch will run',
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      });
      const branch = await limitedCall('run_workflow', {
        template_id: conditional.id.toUpperCase(), version: conditional.version, idempotency_key: randomUUID(),
        bindings: [
          authorized.bindings[0],
          ...['n2', 'n3'].map(node => ({ ...authorized.bindings[1], node, approval_id: singleArm.id.toUpperCase() })),
          { node: 'n4', kind: 'input', value: 0 },
          { node: 'n5', kind: 'condition', threshold: 1 },
        ],
      });
      await wait(branch.id, 'succeeded');
      assert.equal((await limitedCall('get_approval', { approval_id: singleArm.id })).used_runs, 1);
      assert.equal((await db.query('SELECT 1 FROM research_jobs WHERE parent_workflow_id=$1', [branch.id])).rowCount, 1);
      await revoke(restricted.client.id);
      const run = await invoke('run_workflow', request(input.id));
      const pending = await wait(run.id, 'waiting_approval');
      const { node, operation_hash } = pending.progress;
      const redacted = await invoke('get_workflow', { run_id: run.id });
      assert.ok(!JSON.stringify(redacted).includes(operation_hash));
      await alice.post(status(run.id), { action: 'approve', node, operation_hash });
      await wait(run.id, 'succeeded');
      const final = await invoke('get_workflow', { run_id: run.id });
      const child = await invoke('get_run', { run_id: final.steps[1].child_id });
      assert.equal(child.status, 'succeeded');
      const bytes = await invoke('read_version', { version_id: child.result.version_id });
      assert.match(Buffer.from(bytes.data_base64, 'base64').toString(), /<svg/);
      assert.equal(
        (await db.query('SELECT external_client_id FROM executor_runs WHERE job_id=$1', [child.id])).rows[0]
          .external_client_id,
        b.client.id,
      );
      const approval = () => ({
        ...pin(review),
        idempotency_key: randomUUID(),
        bindings: [
          { node: 'n1', kind: 'input', value: 2 },
          { node: 'n2', kind: 'approval', automatic: false },
        ],
      });
      const forged = approval();
      forged.bindings[1].automatic = true;
      await assert.rejects(invoke('run_workflow', forged), denied);
      const parked = await invoke('run_workflow', approval());
      await wait(parked.id, 'waiting_approval');
      assert.equal((await invoke('cancel_workflow', { run_id: parked.id })).status, 'cancelled');
      const blocked = await invoke('run_workflow', request(input.id));
      const old = await wait(blocked.id, 'waiting_approval');
      const expiry = await db.query(`SELECT j.available_at=c.expires_at AS bound
        FROM research_jobs j JOIN external_clients c ON c.id=$2 WHERE j.id=$1`, [blocked.id, b.client.id]);
      assert.equal(expiry.rows[0].bound, true);
      await revoke(b.client.id);
      const closed = await alice.get(status(blocked.id));
      assert.equal(closed.job.status, 'cancelled');
      assert.equal(closed.job.error_code, 'external_denied');
      await assert.rejects(alice.post('/jobs/' + blocked.id + '/retry', {}), denied);
      assert.equal((await alice.get(status(blocked.id))).job.status, 'cancelled');
      await assert.rejects(
        alice.post(status(blocked.id), {
          action: 'approve',
          node: old.progress.node,
          operation_hash: old.progress.operation_hash,
        }),
        denied,
      );
      await assert.rejects(invoke('get_workflow', { run_id: blocked.id }), { status: 401 });
      assert.equal(
        (await db.query('SELECT 1 FROM research_jobs WHERE parent_workflow_id=$1', [blocked.id])).rowCount,
        0,
      );
      await alice.post('/jobs/' + blocked.id + '/cancel');
    } finally {
      await stop();
    }
  },
);
