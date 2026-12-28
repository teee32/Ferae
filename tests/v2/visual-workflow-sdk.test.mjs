import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { connectReading } from '../../domain-sdk/reading.ts';
import { confirmOnce } from '../../examples/visual-workflow/run.ts';

const project_id = randomUUID(), id = randomUUID();
const client = connectReading({ project_id });
const { pendingApproval, approve } = client.workflows;
const operation_hash = 'b'.repeat(64), policy = 'f'.repeat(64);
const job = {
  project_id, id, event_cursor: '12', kind: 'workflow', status: 'queued', attempts: 1,
  progress: {
    stage: 'waiting_approval', node: 'n3', operation_hash,
    preview: {
      op: { kind: 'approval', mode: 'manual' },
      binding: { kind: 'approval', node: 'n3', automatic: false },
      policy, inputs: [{ source: 'n2', output: { value: 0 } }],
    },
  },
};

test('only a queued review in the selected project yields a usable confirmation', () => {
  const review = pendingApproval(job);
  assert.equal(review.preview.inputs[0].output.value, 0);
  assert.equal(review.preview.policy, policy);
  assert.equal(review.event_cursor, '12');
  assert.equal(review.node, 'n3');
  assert.equal(review.operation_hash, operation_hash);
  assert.ok(Object.isFrozen(review));
  for (const status of ['running', 'cancelled', 'succeeded', 'failed']) {
    assert.equal(pendingApproval({ ...job, status }), undefined);
  }
  assert.equal(pendingApproval({ ...job, progress: { stage: 'paused' } }), undefined);
  assert.throws(() => pendingApproval({ ...job, project_id: randomUUID() }), { status: 404 });
  assert.throws(() => pendingApproval({ ...job, kind: 'research_task' }), { status: 404 });
  const invalid = { status: 502, code: 'invalid_workflow_approval' };
  for (const patch of [
    { node: 'n2' }, { node: ['n3'] }, { operation_hash: 'bad' }, { preview: null },
    { preview: { ...job.progress.preview, inputs: [] } },
    { preview: { ...job.progress.preview, binding: { ...job.progress.preview.binding, automatic: true } } },
    { preview: { ...job.progress.preview, conditions: [{ source: 'n1', required: 'yes', observed: 'no' }] } },
  ]) assert.throws(() => pendingApproval({ ...job, progress: { ...job.progress, ...patch } }), invalid);
  assert.throws(() => pendingApproval({ ...job, event_cursor: undefined }), invalid);
});

test('agent, executor and publication prompts use the actual pinned file, condition and result', () => {
  const file = { document_id: randomUUID(), revision_id: randomUUID(), filename: 'study.md' };
  const provider = randomUUID();
  const pending = (preview, payload = {}) =>
    pendingApproval({ ...job, payload, progress: { ...job.progress, preview: { ...preview, policy } } });
  const agent = {
    op: { kind: 'agent' },
    binding: { node: 'n3', kind: 'agent', question: '审查指定资料', provider_id: randomUUID(), model_calls: 2 },
    inputs: [{ source: 'n2', output: { file_node: 'n1' } }],
  };
  const review = pending(agent, {
    files: { n1: file, n2: { filename: 'unrelated.md' } },
    providers: { n3: provider }, unrelated: 'unrelated node arguments',
  });
  assert.deepEqual(review.preview.inputs[0].file, file);
  assert.equal(review.preview.provider_revision_id, provider);
  assert.equal(review.preview.binding.question, agent.binding.question);
  assert.ok(!JSON.stringify(review).includes('unrelated'));
  assert.throws(() => pending(agent, { providers: { n3: provider } }), { status: 502 });
  assert.throws(() => pending(agent, { files: { n1: file } }), { status: 502 });
  const executor = {
    op: { kind: 'executor' },
    binding: { node: 'n3', kind: 'executor', tool: 'beam.solve', version: '1', environment: 'linux', output_kind: 'csv' },
    inputs: [{ source: 'n1', output: { version_id: randomUUID() } }],
    conditions: [{ source: 'n2', required: 'no', observed: 'no' }],
  };
  assert.deepEqual(pending(executor).preview, { ...executor, policy });
  const permit = { mode: 'each', request_id: randomUUID() };
  const permitted = { ...executor, execution_approval: permit };
  assert.deepEqual(pending(permitted).preview.execution_approval, permit);
  assert.throws(() => pending(permitted, { external_client_id: randomUUID() }), { status: 502 });
  assert.throws(() => pending({ ...permitted, binding: { ...executor.binding, approval_id: randomUUID() } }), { status: 502 });
  for (const malformed of [null, {}, { mode: 'unlimited' }, { mode: 'each', request_id: 'bad' }]) {
    assert.throws(() => pending({ ...executor, execution_approval: malformed }), { status: 502 });
  }
  assert.throws(() => pending({ ...executor, inputs: job.progress.preview.inputs }), { status: 502 });
  const publish = {
    op: { kind: 'publish' }, binding: null, inputs: [{ source: 'n2', output: { report: '# 结果', versions: [] } }],
  };
  assert.deepEqual(pending(publish).preview.inputs, publish.inputs);
});

test('agent approvals identify direct knowledge and one file by source and reject ambiguous snapshots', () => {
  const file = { document_id: randomUUID(), revision_id: randomUUID(), filename: 'study.md' };
  const visual = {
    nodes: [{ id: 'n1', op: { kind: 'file' } }, { id: 'n2', op: { kind: 'knowledge', limit: 2 } },
      { id: 'n3', op: { kind: 'agent' } }, { id: 'n4', op: { kind: 'condition', cmp: 'gte' } }],
    edges: [{ source: 'n1', target: 'n3' }, { source: 'n2', target: 'n3' }, { source: 'n4', target: 'n3', when: 'yes' }],
  };
  const payload = { visual, files: { n1: file }, providers: { n3: randomUUID() } };
  const preview = {
    policy, op: { kind: 'agent' },
    binding: { node: 'n3', kind: 'agent', question: '核对文献原文', provider_id: randomUUID(), model_calls: 2 },
    conditions: [{ source: 'n4', required: 'yes', observed: 'yes' }],
  };
  const review = (inputs, plan = visual) => pendingApproval({ ...job, payload: { ...payload, visual: plan },
    progress: { ...job.progress, preview: { ...preview, inputs } } });
  const doc = { source: 'n1', output: { file_node: 'n1' } };
  const pin = { entry_id: randomUUID(), version: 2, content_hash: 'a'.repeat(64) };
  const background = (references, value = references.length) => ({ source: 'n2', output: { value, references } });
  for (const inputs of [[doc, background([pin])], [background([pin]), doc], [doc, background([])]]) {
    const result = review(inputs).preview.inputs;
    assert.deepEqual(result.find(i => i.file).file, file);
    assert.deepEqual(result.find(i => i.knowledge).knowledge, inputs.find(i => i.source === 'n2').output.references);
  }
  const invalid = { code: 'invalid_workflow_approval' };
  for (const inputs of [
    [doc], [doc, doc], [background([pin])], [doc, background([pin]), background([])],
    [doc, background([pin, pin])], [doc, background([pin], 2)], [doc, { source: 'n2', output: { value: 1 } }],
    [doc, { ...background([pin]), source: 'n4' }], [doc, background([{ ...pin, version: 0 }])],
    [doc, background([{ ...pin, content_hash: '' }])], [doc, background([{ ...pin, entry_id: 'wrong' }])],
    [doc, background([{ ...pin, content: 'Do not send' }])],
  ]) assert.throws(() => review(inputs), invalid);
  for (const op of [{ kind: 'input' }, { kind: 'approval' }, { kind: 'knowledge', limit: 5 }]) {
    assert.throws(() => review([doc, background([pin])], {
      ...visual, nodes: visual.nodes.map(n => n.id === 'n2' ? { ...n, op } : n),
    }), invalid);
  }
});

test('CLI and SDK never apply an old confirmation to another wait or a later node', async t => {
  const posts = [];
  let current = job;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, '/api/v1/jobs/' + id + '/visual-workflow');
    if (init.method === 'POST') {
      posts.push(JSON.parse(init.body));
      return Response.json({ ...job, status: 'running' });
    }
    return Response.json({ job: current, decisions: [] });
  });
  const review = pendingApproval(job);
  const marker = '12:' + operation_hash;
  await assert.rejects(confirmOnce(client, id, operation_hash), /审批已变化/);
  await assert.rejects(approve({ ...review, project_id: randomUUID() }), { status: 404 });
  current = { ...job, event_cursor: '13' };
  await assert.rejects(confirmOnce(client, id, marker), /审批已变化/);
  await assert.rejects(approve(review), { status: 409 });
  current = { ...job, progress: { ...job.progress, operation_hash: 'e'.repeat(64) } };
  await assert.rejects(confirmOnce(client, id, marker), /审批已变化/);
  await assert.rejects(approve(review), { status: 409 });
  current = { ...job, status: 'cancelled' };
  await assert.rejects(confirmOnce(client, id, marker), /审批已变化/);
  assert.deepEqual(posts, []);
  current = job;
  await confirmOnce(client, id, marker);
  assert.deepEqual(posts, [{ action: 'approve', node: 'n3', operation_hash }]);
});
