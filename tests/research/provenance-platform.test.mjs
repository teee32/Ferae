import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { manifest, planReplay } from '../../sdk/client/src/protocol/provenance/lineage.ts';
import { capabilityProject } from '../contracts/capability-project.mjs';

test('project readers can trace published platform files without seeing private agent runs', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { db, api, project, owner, editor, outsider, workspace, save } = await capabilityProject(t);
  const { transaction } = await import('../../server/db.ts');
  const { digest } = await import('../../server/research/text.ts');
  const { beginVersion, insertChunk, seal, lockWriter } = await import('../../server/runs/versions.ts');
  const graph = (id, actor = owner, status = 200) =>
    api(actor, '/projects/' + project + '/provenance/' + id, undefined, status);
  const seed = await save(owner, 'csv', 'day,load\nMonday,2');
  assert.equal((await graph(seed.id)).nodes[0].origin, 'upload');

  // Seed private task receipts in the integrated schema using the real
  // immutable version transactions, without starting an external process.
  const group = randomUUID(), exportRun = randomUUID(), editRun = randomUUID(), proposal = randomUUID();
  const privateGoal = 'Private comparison plan', privateName = 'private-plot.svg';
  await db.query(`INSERT INTO agent_groups(id,user_id,project_id,goal,mode,max_concurrency,budget,request_key,request_hash)
    VALUES($1,$2,$3,$4,'graph',2,'{}',$5,$6)`, [group, editor.id, project, privateGoal, randomUUID(), digest(privateGoal)]);
  async function task(client, run, ordinal, spec) {
    await lockWriter(client, editor.id, project);
    await client.query(`INSERT INTO research_jobs(id,user_id,workspace_id,project_id,kind,queue,status,payload)
      VALUES($1,$2,$3,$4,'agent_task','agent','running',$5)`,
    [run, editor.id, workspace, project, { group_id: group, task_key: spec.key }]);
    await client.query(`INSERT INTO agent_tasks(job_id,group_id,task_key,ordinal,spec,pin,budget,phase)
      VALUES($1,$2,$3,$4,$5,'{}','{}','running')`, [run, group, spec.key, ordinal, spec]);
  }
  async function finish(client, run, result) {
    await client.query("UPDATE agent_tasks SET phase='succeeded',finished_at=now() WHERE job_id=$1", [run]);
    await client.query("UPDATE research_jobs SET status='succeeded',result=$2 WHERE id=$1", [run, result]);
  }
  async function publish(client, provenance, kind, text, inputs, head) {
    const bytes = Buffer.from(text), sha256 = digest(bytes);
    const draft = await beginVersion(client, editor.id, {
      kind, project_id: project, input_version_ids: inputs,
      artifact_id: head?.artifact_id ?? null, expected_version_id: head?.id ?? null,
    }, { sha256, byte_size: bytes.length }, provenance);
    await insertChunk(client, draft.id, 0, sha256, bytes);
    return seal(client, draft, true);
  }
  const [primary, secondary] = await transaction(async client => {
    const inputs = [seed.id];
    await task(client, exportRun, 0, {
      key: 'export', kind: 'tool', goal: privateGoal, tool: 'plot', version: digest('package'),
      installation_id: randomUUID(), environment: randomUUID(), input_version_ids: inputs, output_kind: 'md',
    });
    const primary = await publish(client, { run: exportRun }, 'md', 'Draft findings', inputs);
    const text = '<svg/>';
    const secondary = await publish(client, {
      key: digest('agent/' + exportRun + '/' + privateName), hash: digest(text),
    }, 'svg', text, inputs);
    await client.query(`INSERT INTO agent_outputs(job_id,name,version_id)
      VALUES($1,'draft.md',$2),($1,$3,$4)`, [exportRun, primary.id, privateName, secondary.id]);
    await finish(client, exportRun, {
      text: 'Private diagnostic', version_id: primary.id, artifact_id: primary.artifact_id, version_ids: [primary.id, secondary.id],
    });
    return [primary, secondary];
  });
  assert.equal(primary.run_id, exportRun);
  assert.equal(secondary.run_id, null);
  const inputs = [primary.id, secondary.id];
  await transaction(async client => {
    await task(client, editRun, 1, {
      key: 'review', kind: 'tool', goal: privateGoal, tool: 'writing.revise', context: 'Private candidate',
      edit_version_id: primary.id, input_version_ids: [primary.id], depends_on: ['export'], share_from: ['export'],
    });
    await client.query(`INSERT INTO agent_proposals(id,job_id,base_id,candidate,input_ids)
      VALUES($1,$2,$3,'Private candidate',$4)`, [proposal, editRun, primary.id, inputs]);
    await finish(client, editRun, { proposal_id: proposal });
    await client.query("UPDATE agent_groups SET status='succeeded' WHERE id=$1", [group]);
  });
  // The current head advanced between the proposal and approval. Only the
  // reviewed base is an input, while the newer head is the edit parent.
  const head = await save(owner, primary.kind, 'Manual addition', {
    artifact_id: primary.artifact_id, expected_version_id: primary.id,
  });
  const applied = await transaction(async client => {
    await lockWriter(client, editor.id, project);
    const version = await publish(client, { run: editRun }, head.kind, 'Reviewed findings', inputs, head);
    await client.query('UPDATE agent_proposals SET applied_id=$2,selection=$3 WHERE id=$1',
      [proposal, version.id, [digest('selected changes')]]);
    return version;
  });

  await t.test('only a released version is a visual group handoff, including a non-primary file', async () => {
    const diagrams = '/projects/' + project + '/visual-workflows';
    const template = await api(owner, diagrams, {
      name: 'Review a shared plot',
      visual: {
        concurrency: 1,
        nodes: [{ id: 'n1', x: 0, y: 0, op: { kind: 'handoff', source: 'group' } },
          { id: 'n2', x: 220, y: 0, op: { kind: 'report' } }],
        edges: [{ source: 'n1', target: 'n2' }],
      },
    }, 201);
    const launch = (fields, status) => api(owner, diagrams + '/runs', {
      template_id: template.id, version: template.version, bindings: [{ node: 'n1', kind: 'handoff', ...fields }],
    }, status, { 'idempotency-key': randomUUID() });
    await launch({ run_id: exportRun }, 400);
    await launch({ version_id: exportRun }, 404);
    const job = await launch({ version_id: secondary.id }, 202);
    const { startResearchWorker } = await import('../../server/research/worker.ts');
    const stop = await startResearchWorker();
    try {
      const signal = AbortSignal.timeout(15_000);
      for (;;) {
        const current = await api(owner, '/jobs/' + job.id);
        if (current.status === 'succeeded') break;
        assert.ok(['running', 'queued'].includes(current.status), current.error_code);
        await delay(50, undefined, { signal });
      }
      const steps = (await api(owner, '/jobs/' + job.id + '/steps')).items;
      assert.deepEqual(steps[1].output.versions, [secondary.id]);
    } finally { await stop(); }
  });

  await t.test('readers see the published graph, not personal tasks or replay controls', async () => {
    await graph(seed.id, outsider, 404);
    await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'viewer')", [project, outsider.id]);
    const data = await graph(seed.id, outsider);
    assert.equal(data.can_write, false);
    const nodes = new Map(data.nodes.map(n => [n.id, n]));
    assert.equal(nodes.size, 4);
    assert.equal(nodes.get(seed.id).origin, 'upload');
    for (const version of [primary, secondary, applied]) {
      const node = nodes.get(version.id);
      assert.equal(node.origin, 'agent');
      assert.equal(node.run, null);
      assert.equal(node.author_id, editor.id);
      assert.deepEqual(node.input_version_ids, version.input_version_ids);
      assert.throws(() => planReplay(data, node.id, new Set()));
    }
    assert.equal(nodes.get(applied.id).parent_id, head.id);
    assert.equal(nodes.get(primary.id).head_id, applied.id);
    const exported = manifest(data, applied.id)['@graph'];
    assert.equal(exported.filter(n => n['vr:origin'] === 'agent').length, 3);
    assert.ok(!exported.some(n => n['@type'] === 'CreateAction'));
    const serialized = JSON.stringify([data, exported]);
    for (const hidden of [group, exportRun, editRun, proposal, privateGoal, privateName, 'Private diagnostic', 'Private candidate']) {
      assert.ok(!serialized.includes(hidden), 'private agent metadata leaked');
    }
    await api(editor, '/jobs/' + exportRun, undefined, 404);
    await api(outsider, '/runs/' + exportRun, undefined, 404);
    await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project, outsider.id]);
    await graph(applied.id, outsider, 404);
  });

  await t.test('an inconsistent platform receipt cannot become an upload or a replayable run', async () => {
    async function invalid(id) {
      const reply = await api(owner, '/projects/' + project + '/provenance/' + id + '?scope=inputs', undefined, 409);
      assert.equal(reply.error.code, 'provenance_incomplete');
      assert.ok(!JSON.stringify(reply).includes(exportRun));
    }
    const other = await api(owner, '/projects', { title: 'Other', visibility: 'private' }, 201);
    await api(owner, '/projects/' + other.id + '/provenance/' + secondary.id, undefined, 404);
    await db.query('UPDATE agent_groups SET project_id=$1 WHERE id=$2', [other.id, group]);
    await invalid(primary.id);
    await db.query('UPDATE agent_groups SET project_id=$1,user_id=$2 WHERE id=$3', [project, owner.id, group]);
    await invalid(secondary.id);
    await db.query('UPDATE agent_groups SET user_id=$1 WHERE id=$2', [editor.id, group]);
    await db.query("UPDATE agent_tasks SET phase='failed' WHERE job_id=$1", [exportRun]);
    await invalid(primary.id);
    await db.query("UPDATE agent_tasks SET phase='succeeded' WHERE job_id=$1", [exportRun]);
    await db.query("UPDATE agent_outputs SET name='renamed.svg' WHERE version_id=$1", [secondary.id]);
    await invalid(secondary.id);
    await db.query('UPDATE agent_outputs SET name=$1 WHERE version_id=$2', [privateName, secondary.id]);
    await db.query('UPDATE agent_proposals SET input_ids=$1 WHERE id=$2', [[primary.id], proposal]);
    await invalid(applied.id);
    await db.query('DELETE FROM agent_outputs WHERE version_id=$1', [secondary.id]);
    await invalid(secondary.id);
    await db.query("UPDATE research_jobs SET result=result-'artifact_id' WHERE id=$1", [exportRun]);
    await invalid(primary.id);
  });
});
