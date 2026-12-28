import assert from 'node:assert/strict';
import test from 'node:test';
import { modelIssue, replaceBinding, subflowIssue } from '../../sdk/client/src/protocol/workflows/visual/types.ts';
import { conditionSummary, inputSummary, operationSummary } from '../../sdk/client/src/protocol/workflows/visual/review.ts';

test('condition preview uses the recorded branch and its actual number, never a stale or guessed value', () => {
  const run = { payload: {
    visual: { nodes: [{ id: 'n3', op: { kind: 'condition', cmp: 'lte' } }] },
    bindings: [{ node: 'n3', kind: 'condition', threshold: 0 }],
  } };
  const gate = { source: 'n3', required: 'no', observed: 'no' };
  const record = { pins: { node: 'n3' }, status: 'succeeded', output: { value: 3, branch: 'no' } };
  assert.equal(conditionSummary(run, [record], gate), 'n3 · 判断「3 不超过 0」 · 要求「否」 · 实际「否」');
  assert.equal(conditionSummary(run, [], gate), 'n3 · 要求「否」 · 实际「否」');
  assert.equal(conditionSummary(run, [record], { ...gate, observed: 'yes' }), 'n3 · 要求「否」 · 实际「是」');
  assert.equal(conditionSummary(run, [record], { ...gate, observed: null }), 'n3 · 要求「否」 · 实际「未执行」');
});

test('approval details resolve the exact file pin and model, including through an intermediate review node', () => {
  const run = { payload: {
    files: { n1: { filename: 'study.md', revision_id: 'old-study' }, n2: { filename: 'other.md', revision_id: 'other' } },
    bindings: [
      { node: 'n4', kind: 'agent', question: '比较两项研究', model_calls: 2 },
      { node: 'n5', kind: 'executor', tool: 'beam.solve', version: '1', environment: 'linux', output_kind: 'csv' },
    ],
    providers: { n4: 'pinned-model' },
  } };
  assert.equal(inputSummary(run, { source: 'n3', output: { file_node: 'n1' } }), 'n3 · study.md · 资料修订 old-study');
  assert.equal(inputSummary(run, { source: 'n3', output: { value: 0 } }), 'n3 · 0');
  assert.equal(inputSummary(run, { source: 'n5', output: { version_id: 'immutable-output', child_id: 'child' } }),
    'n5 · 产物版本 immutable-output');
  assert.deepEqual(operationSummary(run, 'n4'), ['问题 · 比较两项研究', '模型修订 pinned-model · 最多调用 2 次']);
  assert.deepEqual(operationSummary(run, 'n5'), ['程序 beam.solve · v1 · linux', '输出类型 csv']);
});

test('a condition or input change clears affected automatic decisions without touching parallel branches', () => {
  const condition = { node: 'n1', kind: 'condition', threshold: 1 };
  const manual = { node: 'n2', kind: 'approval', automatic: true };
  const grant = { node: 'n3', kind: 'executor', approval_id: 'previous' };
  const unchanged = { ...manual, node: 'n4' };
  const list = [condition, manual, grant, unchanged];
  const selected = new Set(['n1', 'n2', 'n3']);
  const updated = replaceBinding(list, { ...condition, threshold: 0 }, selected);
  assert.equal(updated[1].automatic, false);
  assert.equal(updated[2].approval_id, undefined);
  assert.equal(updated[3].automatic, true);
  assert.equal(manual.automatic, true);
  assert.equal(grant.approval_id, 'previous');
  const confirmed = replaceBinding(updated, manual, selected);
  assert.equal(confirmed[1].automatic, true);
  assert.equal(confirmed[2].approval_id, undefined);
});

test('a tool-capable provider must match the selected chat profile and current model revision', () => {
  const model = { id: 'chat', purpose: 'chat', revision_id: 'current' };
  const capabilities = { provider_id: 'chat', revision_id: 'current', tools: true };
  assert.equal(modelIssue(model.id, model, capabilities), '');
  assert.ok(modelIssue(model.id, model, null));
  assert.ok(modelIssue(model.id, model, { ...capabilities, provider_id: 'old' }));
  assert.ok(modelIssue(model.id, model, { ...capabilities, revision_id: 'old' }));
  assert.ok(modelIssue(model.id, model, { ...capabilities, tools: null }));
  assert.ok(modelIssue(model.id, model, { ...capabilities, tools: false }));
  assert.ok(modelIssue(model.id, { ...model, purpose: 'embedding' }, capabilities));
});

test('only the chosen numeric subflow from the target project and requested version validates', () => {
  const selected = { kind: 'subflow', template_id: 'plan', version: 2 };
  const visual = {
    nodes: [{ id: 'n1', op: { kind: 'input' } }, { id: 'n2', op: { kind: 'tool', tool: 'square' } }],
    edges: [{ source: 'n1', target: 'n2' }],
  };
  const plan = { id: 'plan', version: 2, project_id: 'project', visual };
  assert.equal(subflowIssue('project', selected, plan), '');
  assert.ok(subflowIssue('project', selected, null));
  assert.ok(subflowIssue('other', selected, plan));
  assert.ok(subflowIssue('project', selected, { ...plan, id: 'previous' }));
  assert.ok(subflowIssue('project', selected, { ...plan, version: 1 }));
  assert.ok(subflowIssue('project', selected, { ...plan, visual: { ...visual, edges: [] } }));
  const nodes = [visual.nodes[0], { id: 'n2', op: { kind: 'report' } }];
  assert.ok(subflowIssue('project', selected, { ...plan, visual: { ...visual, nodes } }));
});
