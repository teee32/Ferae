import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { capabilityProject } from '../contracts/capability-project.mjs';

test('project policy, Agent dispatch, private receipts and reviewed versions share one database', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 120_000,
}, async t => {
  const { api, db, editor, owner, project, save } = await capabilityProject(t);
  const { readingHost } = await import('../../server/platform/reading.ts');
  const { processAgentTask } = await import('../../server/platform/orchestration/worker.ts');
  const { claimTasks } = await import('../../server/platform/orchestration/scheduler.ts');
  const { claimJob } = await import('../../server/research/jobs.ts');
  const { submitRun } = await import('../../server/runs/store.ts');
  const host = readingHost([]);
  const base = '/projects/' + project;
  const rules = base + '/constraints', grants = base + '/run-approvals';
  const csv = await save(editor, 'csv', 'day,reading\n1,2\n2,4\n');
  const operation = {
    tool: 'csv.stats', version: '1', environment: 'local', input_version_ids: [csv.id], kind: 'json',
  };
  const stats = {
    kind: 'tool', key: 'stats', goal: 'Compute statistics', tool: operation.tool, input_version_ids: [csv.id],
  };
  const start = (tasks, status = 202, key = randomUUID()) => api(editor, base + '/agent-groups',
    { goal: 'Compute a private report', tasks }, status, { 'idempotency-key': key });
  const show = group => api(editor, '/agent-groups/' + group.id);
  const usage = async (id, user = editor) => (await api(user, grants + '?id=' + id)).items[0];
  const check = async version => (await db.query('SELECT checks FROM version_checks WHERE version_id=$1', [version])).rows[0];
  const review = (row, action) => api(owner, rules + '/' + row.constraint_id + '/review',
    { action, revision: row.revision, reason: 'Inspect the rule' });
  async function activate(tool, kind, check) {
    const pending = await api(editor, rules, {
      title: 'Project rule', rule: { scope: { tool, kind, actor: 'automation' }, check }, reason: 'Check tool',
    });
    return review(pending, 'approve');
  }
  async function issue(input = { ...operation, agent: { kind: 'builtin' } }) {
    const { id } = await api(editor, grants, input);
    await api(owner, grants + '/' + id + '/review', {
      action: 'approve', reason: 'One operation', expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    return id;
  }
  const allowed = await activate('csv.stats', 'json', { type: 'approval', mode: 'each' });
  await t.test('approval channels, task confirmation and operation inputs are independent', async () => {
    const external = await issue(operation);
    const approval_id = await issue();
    assert.equal((await start([{ ...stats, approval: true }], 403)).error.code, 'approval_required');
    assert.equal((await start([{ ...stats, approval_id: external }], 403)).error.code, 'approval_required');
    const other = await save(editor, 'csv', 'x,y\n0,9\n');
    assert.equal((await start([{ ...stats, approval_id, input_version_ids: [other.id] }], 403)).error.code, 'approval_required');
    const executor = { ...operation, idempotent: true, enabled: () => true };
    await assert.rejects(submitRun(editor, { ...operation, project_id: project, approval_id }, randomUUID(), [executor]),
      { code: 'approval_required' });
    assert.equal((await usage(external)).used_runs, 0);
    const spec = [{ ...stats, approval_id, approval: true }];
    const key = randomUUID();
    const group = await start(spec, 202, key);
    assert.equal(group.id, (await start(spec, 202, key)).id);
    assert.equal(group.status, 'waiting_approval');
    assert.equal(await processAgentTask(host), false);
    await api(editor, '/agent-groups/' + group.id + '/actions', {
      action: 'approve', revision: group.revision, task_key: stats.key,
    });
    assert.equal((await usage(approval_id)).used_runs, 0);
    const run = group.tasks[0].run_id;
    await api(editor, '/jobs/' + run, undefined, 404);
    await api(editor, '/jobs/' + run + '/cancel', {}, 404);
    await api(owner, '/agent-groups/' + group.id, undefined, 404);
    assert.equal(await claimJob('batch'), null);
    assert.equal(await claimJob('interactive'), null);
    assert.equal(await claimJob(executor), null);

    // Crash after committing the immutable intent, before returning a result.
    const [reserved] = await claimTasks(host, 1);
    assert.equal(reserved.task.job_id, run);
    assert.equal((await usage(approval_id)).used_runs, 1);
    await db.query("UPDATE research_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [run]);
    assert.equal(await processAgentTask(host), true);
    const done = await show(group);
    assert.equal(done.status, 'succeeded', JSON.stringify(done.tasks));
    const result = done.tasks[0].result;
    const version = await api(editor, '/artifact-versions/' + result.version_id);
    assert.deepEqual(version.input_version_ids, [csv.id]);
    assert.equal(version.run_id, run);
    assert.equal((await api(owner, '/artifact-versions/' + version.id)).run_id, null);
    assert.equal((await api(owner, '/artifacts/' + version.artifact_id)).run_id, null);
    assert.deepEqual((await check(version.id)).checks, [{ constraint_id: allowed.constraint_id, revision: allowed.revision }]);
    const trail = await usage(approval_id);
    assert.equal(trail.used_runs, 1);
    assert.equal(trail.operation.agent.kind, 'builtin');
    assert.deepEqual(trail.runs, []);
    assert.deepEqual(trail.agent_runs, [run]);
    assert.deepEqual((await usage(approval_id, owner)).agent_runs, []);
    const steps = (await api(editor, '/agent-runs/' + run + '/steps')).items;
    assert.equal(steps.length, 1);
    assert.equal(steps[0].pins.approval_id, approval_id);
    await api(owner, '/agent-runs/' + run + '/steps', undefined, 404);
    const graph = await api(owner, base + '/provenance/' + version.id);
    assert.equal(graph.nodes.find(node => node.id === version.id).origin, 'agent');
    assert(!JSON.stringify(graph).includes(approval_id));
    assert.equal((await start([{ ...stats, approval_id }], 403)).error.code, 'approval_required');
  });

  await t.test('a single-use approval cannot start two different Agent jobs', async () => {
    const approval_id = await issue();
    const tasks = [{ ...stats, approval_id }];
    const groups = await Promise.all([start(tasks), start(tasks)]);
    await Promise.all(groups.map(() => processAgentTask(host)));
    const nodes = (await Promise.all(groups.map(show))).map(g => g.tasks[0]);
    assert.deepEqual(nodes.map(node => node.status).sort(), ['failed', 'succeeded']);
    assert.equal(nodes.find(node => node.status === 'failed').error_code, 'approval_required');
    const trail = await usage(approval_id);
    assert.equal(trail.used_runs, 1);
    assert.deepEqual(trail.agent_runs, [nodes.find(node => node.status === 'succeeded').run_id]);
  });

  await t.test('withdrawal between computation and publication discards all output', async () => {
    const approval_id = await issue();
    const group = await start([{ ...stats, approval_id }]);
    await processAgentTask({
      ...host,
      async execute(request) {
        const answer = await host.execute(request);
        await api(editor, grants + '/' + approval_id + '/review', { action: 'revoke', reason: 'Stop this work' });
        return answer;
      },
    });
    const [task] = (await show(group)).tasks;
    assert.equal(task.status, 'failed');
    assert.equal(task.error_code, 'approval_required');
    assert.equal(task.result, null);
    assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [task.run_id])).rowCount, 0);
    assert.equal((await usage(approval_id)).status, 'revoked');
  });

  await t.test('shared versions are resolved before checking the downstream input', async () => {
    const proof = await activate('research.report', 'markdown', {
      type: 'required', from: { source: 'input', index: 0 }, field: 'rows',
    });
    const summary = { kind: 'tool', key: 'report', tool: 'research.report', goal: 'Report on selected output',
      depends_on: ['stats'], share_from: ['stats'] };
    const group = await start([{ ...stats, approval_id: await issue() }, summary]);
    await processAgentTask(host);
    await processAgentTask(host);
    const done = await show(group);
    assert.equal(done.status, 'succeeded', JSON.stringify(done.tasks));
    const [analysis, report] = done.tasks;
    const result = await api(owner, '/artifact-versions/' + report.result.version_id);
    assert.deepEqual(result.input_version_ids, [analysis.result.version_id]);
    const { config } = await import('../../server/config.ts');
    const metadata = '/artifact-versions/' + analysis.result.version_id;
    assert.ok(report.result.text.includes('](' + config.publicOrigin + '/api/v1' + metadata + ')'));
    assert.ok(!report.result.text.includes('#view='));
    assert.equal((await api(owner, metadata)).id, analysis.result.version_id);
    assert.deepEqual((await check(result.id)).checks, [{ constraint_id: proof.constraint_id, revision: proof.revision }]);
    await review(proof, 'disable');
  });

  await t.test('object and line protections, project rules and proposal review all apply to one replacement', async () => {
    const text = 'Object.\n\nLine.\n\nUnchanged.\n\nDraft.\n';
    const file = await save(editor, 'markdown', text);
    const artifact = '/artifacts/' + file.artifact_id;
    const context = await api(editor, artifact + '/edit-context');
    const first = context.objects.find(item => item.kind === 'paragraph' && item.start === 0);
    await api(owner, artifact + '/edit-boundaries', { kind: first.kind, object_id: first.object_id, version_id: file.id });
    await api(owner, artifact + '/agent-protection', { head_id: file.id, revision: 0, ranges: [{ start: 3, end: 3 }] },
      200, {}, 'PUT');
    const edit = { kind: 'tool', key: 'edit', goal: 'Review proposed changes', tool: 'writing.revise',
      edit_version_id: file.id, input_version_ids: [file.id],
      context: text.replace('Object.', 'New object.').replace('Line.', 'New line.').replace('Draft.', 'Final.') };
    const group = await start([edit]);
    await processAgentTask(host);
    const [task] = (await show(group)).tasks;
    const proposal = '/agent-proposals/' + task.result.proposal_id;
    const { groups } = await api(editor, proposal);
    assert.deepEqual(groups.map(group => group.reason), ['protected', 'protected', null]);
    const apply = (groups, status) => api(editor, proposal + '/accept', { head_id: file.id, groups }, status);
    assert.equal((await apply([groups[0].id], 409)).error.code, 'edit_blocked');
    const rule = await activate('writing.revise', 'markdown', { type: 'forbid', operation: 'publish' });
    assert.equal((await apply([groups[2].id], 422)).error.code, 'constraint_violation');
    assert.equal((await api(owner, artifact)).id, file.id);
    await review(rule, 'disable');
    const accepted = await apply([groups[2].id], 200);
    assert.equal(accepted.version.parent_id, file.id);
    const final = (await db.query('SELECT content FROM work_chunks WHERE version_id=$1', [accepted.version.id])).rows[0];
    assert.equal(final.content.toString(), text.replace('Draft.', 'Final.'));
  });
});
