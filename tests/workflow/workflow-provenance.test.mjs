import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { manifest, planReplay } from '../../sdk/client/src/protocol/provenance/lineage.ts';
import { capabilityProject } from '../contracts/capability-project.mjs';

test('replay stops at reports and client edits, even on a changed upstream path', () => {
  for (const [origin, message] of [['workflow', /工作流/], ['client_edit', /审阅/], ['client_upload', /客户端/]]) {
    const graph = { nodes: [
      { id: 'initial', head_id: 'new', origin: 'upload', input_version_ids: [], run: null },
      { id: 'review', head_id: 'review', origin, input_version_ids: ['initial'], run: null },
      { id: 'target', head_id: 'target', origin: 'executor', input_version_ids: ['review'], run: { id: 'task' } },
    ] };
    assert.throws(() => planReplay(graph, 'review', new Set()), message);
    assert.throws(() => planReplay(graph, 'target', new Set(['initial'])), message);
    assert.deepEqual(planReplay(graph, 'target', new Set()).steps.map(step => step.id), ['target']);
  }
});

test('project readers can trace published reports and accepted external edits without private job or audit data', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const executors = [];
  const { app, db, api, owner, editor, outsider, project, workspace, save } = await capabilityProject(t, { executors });
  const base = '/projects/' + project;
  const clients = base + '/external-clients';
  const diagrams = base + '/visual-workflows';
  const path = id => base + '/provenance/' + id;
  const seed = await save(owner, 'markdown', 'sealed source');
  const grant = (label, version, scope) => api(editor, clients, {
    label, scopes: ['file.read', scope], version_ids: [version],
    output_kinds: scope === 'file.publish' ? ['markdown'] : [],
    expires_at: new Date(Date.now() + 3600000).toISOString(),
  }, 201);
  async function call(client, name, args) {
    const response = await app.inject({
      method: 'POST', url: '/api/v1/external/call',
      headers: { authorization: 'Bearer ' + client.token },
      payload: { name, arguments: { ...args, idempotency_key: randomUUID() } },
    });
    assert.equal(response.statusCode, 200, name);
    return response.json().result;
  }
  const uploader = await grant('个人发布客户端', seed.id, 'file.publish');
  const first = await call(uploader, 'publish_file', {
    kind: 'markdown', input_version_ids: [seed.id], data_base64: Buffer.from('Original statement').toString('base64'),
  });
  const contributor = await grant('个人校对客户端', first.version_id, 'file.propose');
  const edit = await call(contributor, 'propose_edit', {
    version_id: first.version_id, before_text: 'Original', after_text: 'Reviewed', rationale: 'Private proposal reason',
  });
  const { result_version_id: accepted } = await api(owner, base + '/external-edits/' + edit.id + '/review', {
    action: 'accept', operation_hash: edit.operation_hash,
  });
  const template = await api(editor, diagrams, {
    name: '个人复核方法',
    visual: {
      concurrency: 1,
      nodes: ['version', 'report', 'publish'].map((kind, i) => ({ id: 'n' + (i + 1), op: { kind }, x: 220 * i, y: 0 })),
      edges: [{ source: 'n1', target: 'n2' }, { source: 'n2', target: 'n3' }],
    },
  }, 201);
  const job = await api(editor, diagrams + '/runs', {
    template_id: template.id, version: template.version, bindings: [{ node: 'n1', kind: 'version', version_id: accepted }],
  }, 202, { 'idempotency-key': randomUUID() });
  async function wait(stage) {
    for (let i = 0; i < 200; i++) {
      const current = await api(editor, '/jobs/' + job.id);
      if (current.status === stage || current.progress.stage === stage) return current;
      assert.ok(!['failed', 'succeeded', 'cancelled'].includes(current.status), current.error_code);
      await delay(100);
    }
    assert.fail('Workflow did not reach ' + stage);
  }
  const { startResearchWorker } = await import('../../server/research/worker.ts');
  const stop = await startResearchWorker();
  let report;
  try {
    const { progress } = await wait('waiting_approval');
    await api(editor, '/jobs/' + job.id + '/visual-workflow', {
      action: 'approve', node: progress.node, operation_hash: progress.operation_hash,
    });
    report = (await wait('succeeded')).result.published;
  } finally {
    await stop();
  }

  await api(outsider, path(report.version_id), undefined, 404);
  await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'viewer')", [project, outsider.id]);
  const reader = outsider;
  await t.test('the project view retains actual pins, author and edit parent without manufacturing a run', async () => {
    await api(reader, diagrams + '/' + template.id, undefined, 404);
    await api(reader, '/jobs/' + job.id + '/visual-workflow', undefined, 404);
    const graph = await api(reader, path(seed.id));
    assert.equal(graph.can_write, false);
    const nodes = new Map(graph.nodes.map(node => [node.id, node]));
    assert.equal(nodes.size, 4);
    assert.equal(nodes.get(seed.id).origin, 'upload');
    assert.equal(nodes.get(first.version_id).origin, 'client_upload');
    assert.equal(nodes.get(first.version_id).head_id, accepted);
    assert.equal(nodes.get(accepted).origin, 'client_edit');
    assert.equal(nodes.get(accepted).parent_id, first.version_id);
    assert.equal(nodes.get(accepted).author_id, editor.id);
    assert.deepEqual(nodes.get(accepted).input_version_ids, [seed.id]);
    assert.equal(nodes.get(report.version_id).origin, 'workflow');
    assert.equal(nodes.get(report.version_id).relation, 'downstream');
    assert.deepEqual(nodes.get(report.version_id).input_version_ids, [accepted]);
    assert.ok(graph.nodes.every(node => node.run === null));
    const inputs = await api(reader, path(report.version_id) + '?scope=inputs');
    assert.deepEqual(inputs.nodes.map(node => node.id), [seed.id, accepted, report.version_id]);
    const exported = manifest(inputs)['@graph'];
    assert.equal(exported.find(row => row['@id'] === 'urn:uuid:' + report.version_id)['vr:origin'], 'workflow');
    assert.ok(!exported.some(row => row['@type'] === 'CreateAction'));
    const serialized = JSON.stringify([graph, inputs, exported]);
    for (const hidden of [template.name, template.id, job.id, 'visual', 'bindings', 'Original statement', 'Private proposal reason',
      edit.id, edit.operation_hash, uploader.client.id, contributor.client.id, uploader.client.label, contributor.client.label,
      uploader.token, contributor.token]) assert.ok(!serialized.includes(hidden), 'private metadata leaked');
    assert.throws(() => planReplay(inputs, report.version_id, new Set()), /工作流/);
    const malformed = structuredClone(inputs);
    malformed.nodes.find(node => node.id === report.version_id).run = { id: job.id, tool: 'unexpected' };
    assert.ok(!JSON.stringify(manifest(malformed)).includes(job.id));
    assert.throws(() => planReplay(malformed, report.version_id, new Set()), /工作流/);
    const updated = await save(owner, 'markdown', 'updated source', { artifact_id: seed.artifact_id, expected_version_id: seed.id });
    const history = await api(reader, path(report.version_id));
    assert.equal(history.nodes.find(node => node.id === seed.id).head_id, updated.id);
    assert.deepEqual(history.nodes.find(node => node.id === report.version_id).stale_input_ids, [accepted]);
    const named = await save(owner, 'workflow-report', 'user-authored');
    assert.equal((await api(reader, path(named.id))).nodes[0].origin, 'upload');
  });

  await t.test('revocation preserves external attribution while the separate audit is private', async () => {
    for (const { client } of [uploader, contributor]) {
      await api(editor, clients + '/' + client.id, undefined, 200, {}, 'DELETE');
      await api(reader, clients + '/' + client.id + '/audit', undefined, 403);
    }
    const upload = (await api(editor, clients + '/' + uploader.client.id + '/audit')).items;
    assert.ok(upload.some(row => row.operation === 'publish_file' && row.source === 'api' && row.target_id === first.version_id));
    const audit = (await api(owner, clients + '/' + contributor.client.id + '/audit')).items;
    const action = audit.find(row => row.operation === 'review_edit' && row.status === 'accepted');
    assert.equal(action.actor_id, owner.id);
    assert.equal(action.client_id, contributor.client.id);
    assert.equal(action.target_id, accepted);
    assert.equal(action.request_hash, edit.operation_hash);
    const origins = (await api(reader, path(seed.id))).nodes.map(node => node.origin);
    assert.deepEqual(origins, ['upload', 'client_upload', 'client_edit', 'workflow']);
  });

  await t.test('a delegated executor remains traceable as an actual tool run after revocation', async () => {
    const { projectExecutors } = await import('../../server/handoff/domains.ts');
    const { processRun } = await import('../../server/runs/executor.ts');
    const plot = projectExecutors().find(executor => executor.tool === 'plot_csv');
    executors.push(plot);
    const csv = await save(owner, 'csv', 'day,total\nA,12\nB,23');
    const binding = { tool: plot.tool, version: plot.version, environment: plot.environment };
    const agent = await api(editor, clients, {
      label: '个人计算客户端', scopes: ['file.read', 'run.submit'], version_ids: [csv.id],
      tools: [binding], output_kinds: ['svg'], expires_at: new Date(Date.now() + 3600000).toISOString(),
    }, 201);
    const run = await call(agent, 'submit_run', { ...binding, kind: 'svg', input_version_ids: [csv.id] });
    assert.equal(await processRun(plot), true);
    const result = await api(owner, '/runs/' + run.id);
    assert.equal(result.status, 'succeeded', result.error_code);
    await api(editor, clients + '/' + agent.client.id, undefined, 200, {}, 'DELETE');
    const graph = await api(reader, path(result.result.version_id));
    const output = graph.nodes.find(node => node.relation === 'selected');
    assert.equal(output.origin, 'executor');
    assert.equal(output.run.id, run.id);
    assert.equal(output.run.tool, plot.tool);
    const actions = manifest(graph)['@graph'].filter(row => row['@type'] === 'CreateAction');
    assert.equal(actions.length, 1);
    assert.equal(actions[0]['@id'], 'urn:uuid:' + run.id);
    for (const hidden of [agent.client.id, agent.client.label, agent.token]) assert.ok(!JSON.stringify(graph).includes(hidden));
  });

  async function incomplete(id) {
    const response = await api(reader, path(id), undefined, 409);
    assert.equal(response.error.code, 'provenance_incomplete');
    assert.ok(!JSON.stringify(response).includes(job.id));
  }
  await t.test('mismatched workflow publication, identity, project and terminal state fail closed', async () => {
    const foreign = randomUUID();
    await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'other')", [foreign, workspace, owner.id]);
    const { result } = (await db.query('SELECT result FROM research_jobs WHERE id=$1', [job.id])).rows[0];
    const update = (status, author, projectId, value) => db.query(
      'UPDATE research_jobs SET status=$2,user_id=$3,project_id=$4,result=$5 WHERE id=$1',
      [job.id, status, author, projectId, value],
    );
    try {
      await update('failed', editor.id, project, result);
      await incomplete(report.version_id);
      await update('succeeded', owner.id, project, result);
      await incomplete(report.version_id);
      await update('succeeded', editor.id, foreign, result);
      await incomplete(report.version_id);
      for (const field of ['version_id', 'artifact_id']) {
        await update('succeeded', editor.id, project, { published: { ...report, [field]: randomUUID() } });
        await incomplete(seed.id);
      }
    } finally {
      await update('succeeded', editor.id, project, result);
    }
  });
  await t.test('a different delegation cannot claim the accepted edit or the initial upload', async () => {
    try {
      await db.query('UPDATE external_edit_proposals SET operation_hash=$2 WHERE id=$1', [edit.id, '0'.repeat(64)]);
      await incomplete(accepted);
      await db.query('UPDATE external_edit_proposals SET operation_hash=$2 WHERE id=$1', [edit.id, edit.operation_hash]);
      await db.query('UPDATE work_versions SET external_client_id=$2 WHERE id=$1', [accepted, uploader.client.id]);
      await incomplete(report.version_id);
      await db.query('UPDATE work_versions SET external_client_id=$2 WHERE id=$1', [accepted, contributor.client.id]);
      await db.query('UPDATE work_versions SET external_client_id=$2 WHERE id=$1', [first.version_id, contributor.client.id]);
      await incomplete(first.version_id);
      await db.query('UPDATE work_versions SET external_client_id=$2 WHERE id=$1', [first.version_id, uploader.client.id]);
      await db.query('UPDATE work_versions SET author_id=$2 WHERE id=$1', [first.version_id, owner.id]);
      await incomplete(first.version_id);
    } finally {
      await db.query('UPDATE external_edit_proposals SET operation_hash=$2 WHERE id=$1', [edit.id, edit.operation_hash]);
      await db.query('UPDATE work_versions SET external_client_id=$2 WHERE id=$1', [accepted, contributor.client.id]);
      await db.query('UPDATE work_versions SET author_id=$2,external_client_id=$3 WHERE id=$1',
        [first.version_id, editor.id, uploader.client.id]);
    }
    await api(reader, path(report.version_id));
    await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project, reader.id]);
    await api(reader, path(report.version_id), undefined, 404);
  });
});
