import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { beamTool, inspectBeamApproval, resumeBeamApproval, sampleBeam, type BeamStep } from '../../domain-sdk/engineering.js';
import { connectReading } from '../../domain-sdk/reading.js';

const stages: BeamStep[] = ['beam-result', 'csv', 'svg', 'markdown'];

function fixture(t: TestContext, step: BeamStep) {
  const user_id = randomUUID();
  const project_id = randomUUID();
  const project = { id: project_id, status: 'active', can_write: true };
  const client = connectReading({ project_id });
  const target = { artifact_id: randomUUID(), expected_version_id: randomUUID() };
  const files = new Map<string, { body: string; metadata: ReturnType<typeof make> }>();
  function make(kind: string, inputs: string[], body: string, id = randomUUID()) {
    const metadata = {
      id, kind, project_id, artifact_id: id === target.expected_version_id ? target.artifact_id : randomUUID(),
      input_version_ids: inputs, run_id: randomUUID(), sealed_at: new Date().toISOString(),
      byte_size: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex'),
    };
    files.set(id, { metadata, body });
    return metadata;
  }
  make(step, [], 'earlier output', target.expected_version_id);
  const model = make('beam-model', [], JSON.stringify(sampleBeam));
  const solved = make('beam-result', [model.id], JSON.stringify({ mass_kg: 2.7, root_mpa: 1.47, tip_mm: 0.071 }));
  const csv = make('csv', [model.id, solved.id], 'rows');
  const svg = make('svg', [csv.id], 'chart');
  const report = make('markdown', [model.id, solved.id, csv.id, svg.id], 'report');
  const outputs = { 'beam-result': solved, csv, svg, markdown: report };
  function input(kind: BeamStep) {
    return { ...beamTool, kind, tool: kind === 'svg' ? 'plot_csv' : beamTool.tool,
      input_version_ids: outputs[kind].input_version_ids };
  }
  function done(kind: BeamStep) {
    const output = outputs[kind];
    return { id: output.run_id, project_id, input: input(kind), status: 'succeeded', result: { version_id: output.id } };
  }
  const approval = {
    id: randomUUID(), project_id, user_id, client_id: null as string | null, status: 'approved',
    expires_at: new Date(Date.now() + 300_000).toISOString(), used_runs: 0, max_runs: 1, runs: [] as string[],
    operation: { ...input(step), ...target },
  };
  const expected = structuredClone(approval);
  const posted: BeamStep[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const path = new URL(url, 'http://example.invalid').pathname.slice('/api/v1'.length);
    if (path === '/projects/' + project_id) return Response.json(project);
    if (path === '/projects/' + project_id + '/run-approvals') return Response.json({ items: [approval] });
    if (path.startsWith('/artifact-versions/')) {
      const file = files.get(path.split('/')[2]!);
      assert.ok(file);
      return path.endsWith('/content') ? new Response(file.body) : Response.json(file.metadata);
    }
    if (path.startsWith('/runs/')) {
      const kind = stages.find(k => outputs[k].run_id === path.split('/')[2]);
      assert.ok(kind);
      return Response.json(done(kind));
    }
    assert.equal(path, '/runs', 'no new model save or unrelated request');
    const data = JSON.parse(String(options.body));
    const kind: BeamStep = data.kind;
    assert.deepEqual(data, { ...input(kind), project_id, ...(kind === step
      ? { ...target, approval_id: approval.id } : { artifact_id: null, expected_version_id: null }) });
    assert.equal(new Headers(options.headers).get('idempotency-key'), 'beam-approval:' + approval.id + ':' + kind);
    posted.push(kind);
    return Response.json(done(kind));
  });
  return { approval, client, expected, project, posted, model, solved, csv, svg, report };
}

for (const stage of stages) {
  test('resume ' + stage + ' from the exact reviewed prefix without resubmitting earlier steps', async t => {
    const { client, expected, posted, report, model, approval } = fixture(t, stage);
    const inspected = await inspectBeamApproval(client, expected);
    assert.equal(inspected.model.id, model.id);
    assert.deepEqual(posted, []);
    const completed = await resumeBeamApproval(client, expected);
    assert.equal(completed.report.id, report.id);
    assert.deepEqual(posted, stages.slice(stages.indexOf(stage)));
    approval.used_runs++;
    approval.runs.push(report.run_id);
    await assert.rejects(resumeBeamApproval(client, expected), { code: 'approval_used' });
    assert.deepEqual(posted, stages.slice(stages.indexOf(stage)));
  });
}

test('recovery refuses another principal, changed targets, stale permissions and unrelated CSV lineage', async t => {
  const { client, expected, approval, posted, project, csv } = fixture(t, 'svg');
  for (const change of [
    { project_id: randomUUID() }, { user_id: randomUUID() }, { client_id: randomUUID() },
    { status: 'revoked' }, { status: 'pending' }, { expires_at: '2000-01-01T00:00:00Z' },
    { operation: { ...expected.operation, expected_version_id: randomUUID() } },
    { operation: { ...expected.operation, input_version_ids: [randomUUID()] } },
  ]) {
    Object.assign(approval, expected, change);
    await assert.rejects(resumeBeamApproval(client, expected), { code: 'approval_changed' });
  }
  Object.assign(approval, expected);
  project.can_write = false;
  await assert.rejects(resumeBeamApproval(client, expected), { code: 'approval_changed' });
  project.can_write = true;
  csv.input_version_ids = [];
  await assert.rejects(inspectBeamApproval(client, expected), { code: 'invalid_beam' });
  await assert.rejects(resumeBeamApproval(client, expected), { code: 'invalid_beam' });
  assert.deepEqual(posted, []);
});
