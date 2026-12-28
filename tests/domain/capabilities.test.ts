import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { connectReading } from '../../domain-sdk/reading.js';
import { fixture } from './database.js';

test('a domain app keeps one selected revision through knowledge review, a scoped approval, a chart and a new session', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { app, db, workspace, owner, member, login } = await fixture(t, async () => {
    const { projectExecutors } = await import('../../server/handoff/domains.js');
    return { executors: projectExecutors() };
  });
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const project_id = randomUUID();
  const user = async (role: string) => (await db.query<{ id: string }>(
    'SELECT id FROM users WHERE workspace_id=$1 AND role=$2', [workspace, role],
  )).rows[0]!.id;
  const reader = await user('member');
  await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES ($1,$2,$3,'Sensor data')",
    [project_id, workspace, await user('owner')]);
  await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'editor')", [project_id, reader]);
  const edit = connectReading({ api, project_id, headers: member });
  const review = connectReading({ api, project_id, headers: owner });
  const original = await edit.save({ kind: 'csv' }, 'sample,load\nA,10\nB,12\n');
  const proposed = await edit.knowledge.propose({
    title: 'Calibration', content: 'Original load was 10 N at A.', scope: 'samples',
    sources: [{ kind: 'version', version_id: original.id }],
  });
  const query = { q: 'Calibration', scope: 'samples' };
  assert.deepEqual((await edit.knowledge.search(query)).items, []);
  const approval = { action: 'approve' as const, expected_version: proposed.version, note: 'Verified sample A' };
  await assert.rejects(edit.knowledge.review(proposed.entry_id, approval), { status: 403 });
  assert.equal((await review.knowledge.review(proposed.entry_id, approval)).status, 'confirmed');
  assert.equal((await edit.knowledge.search(query)).items[0]!.entry_id, proposed.entry_id);
  const changed = await edit.commit(original, 'sample,load\nA,30\nB,45\n');

  const rule = await edit.constraints.propose({
    title: 'Review every chart', reason: 'Restricted calibration data',
    rule: { scope: { kind: 'svg', tool: 'plot_csv' }, check: { type: 'approval', mode: 'each' } },
  });
  await review.constraints.review(rule.constraint_id, { action: 'approve', revision: rule.revision, reason: 'Validated process' });
  assert.equal((await edit.constraints.list()).items[0]!.status, 'active');
  const binding = { tool: 'plot_csv', version: '1', environment: 'local' };
  const target = { kind: 'svg', input_version_ids: [original.id] };
  await assert.rejects(edit.run(binding, target), { code: 'approval_required' });
  const request = await edit.approvals.request({ ...binding, ...target });
  const granted = await review.approvals.review(request.id, {
    action: 'approve', reason: 'Review original data only', max_runs: 1,
    expires_at: new Date(Date.now() + 3600000).toISOString(),
  });
  const authorized = { ...target, approval_id: granted.id };
  await assert.rejects(edit.run(binding, { ...authorized, input_version_ids: [changed.id] }), { code: 'approval_required' });
  const key = randomUUID();
  const run = await edit.run(binding, authorized, key);
  assert.equal((await edit.run(binding, authorized, key)).id, run.id);
  let completed = run;
  for await (const snapshot of edit.subscribe(run.id)) completed = snapshot;
  assert.equal(completed.status, 'succeeded');
  await assert.rejects(edit.run(binding, authorized), { code: 'approval_required' });
  const grants = await review.approvals.list();
  assert.equal(grants.items[0]!.used_runs, 1);
  const exact = await review.approvals.list({ id: grants.items[0]!.id, status: 'approved', offset: 0, limit: 1 });
  assert.deepEqual(exact.items, [grants.items[0]]);
  assert.equal(exact.total, 1);
  assert.equal(exact.has_more, false);

  const fresh = connectReading({ api, project_id, headers: await login(reader) });
  const graph = await fresh.provenance(completed.result!.version_id, 'inputs');
  assert.equal(graph.scope, 'inputs');
  assert.equal(graph.nodes.length, 2);
  const chart = graph.nodes.find(node => node.id === graph.version_id)!;
  assert.equal(chart.run?.id, run.id);
  assert.deepEqual(chart.input_version_ids, [original.id]);
  assert.deepEqual(chart.stale_input_ids, [original.id]);
  assert.deepEqual(chart.checks, [{ constraint_id: rule.constraint_id, revision: rule.revision }]);
  assert.deepEqual((await fresh.knowledge.search(query)).items, []);
  assert.equal((await fresh.knowledge.search({ ...query, status: 'stale' })).items[0]!.entry_id, proposed.entry_id);
  const source = (await fresh.knowledge.history(proposed.entry_id)).items[0]!.sources[0]!;
  assert.equal(source.kind, 'version');
  assert.equal(source.version_id, original.id);
  assert.equal(source.sha256, original.sha256);
  const svg = new TextDecoder().decode(await fresh.download(chart.id));
  assert.match(svg, /A · 10/);
  assert.doesNotMatch(svg, /A · 30/);
  await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project_id, reader]);
  await assert.rejects(fresh.provenance(chart.id), { status: 404 });
  await assert.rejects(fresh.knowledge.history(proposed.entry_id), { status: 404 });
  await assert.rejects(fresh.approvals.list(), { status: 404 });
  await assert.rejects(fresh.download(original.id), { status: 404 });
});
