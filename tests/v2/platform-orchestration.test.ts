import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { groupDefaults, reserve, settleUsage, sum, taskLimit, zero } from '../../server/platform/orchestration/budget.js';
import { agentContracts } from '../../server/platform/orchestration/contracts.js';
import {
  checkGraph, maxDepth, maxTasks, parseAction, parseGroup, parsePin, parseResult, planTasks, sharedResult,
} from '../../server/platform/orchestration/policy.js';
import type { TaskSpec } from '../../server/platform/orchestration/types.js';

const graph = (tasks: TaskSpec[]) => parseGroup({ goal: '研究', tasks });
const tool = (key: string, depends_on: string[] = []): TaskSpec => ({ key, kind: 'tool', tool: 'csv.select', goal: '选列', depends_on });
const plan: TaskSpec = { key: 'planner', kind: 'plan', goal: '分组', provider_id: randomUUID() };
const pin = { idempotent: true, external: false };

test('agent graphs reject cycles, stale names, implicit context, excessive breadth and longest-path depth', () => {
  const tasks = Array.from({ length: maxDepth + 1 }, (_, i) => tool('t' + i, i ? ['t' + (i - 1)] : []));
  assert.doesNotThrow(() => graph(tasks.slice(0, maxDepth)));
  assert.throws(() => graph(tasks), { code: 'depth_exceeded' });
  assert.throws(() => graph(tasks.toReversed()), { code: 'depth_exceeded' });
  assert.throws(() => graph([tool('a', ['b']), tool('b', ['c']), tool('c', ['a'])]), { code: 'dependency_cycle' });
  assert.throws(() => graph([tool('a', ['missing'])]), { code: 'unknown_dependency' });
  assert.throws(() => graph([tool('a'), tool('a')]), { code: 'duplicate_task' });
  assert.throws(() => graph([tool('a'), { ...tool('b'), share_from: ['a'] }]), { code: 'context_forbidden' });
  assert.throws(() => checkGraph(Array.from({ length: maxTasks + 1 }, (_, i) => tool('t' + i))), { code: 'too_many_tasks' });
  assert.throws(() => graph([{ ...tool('a'), edit_version_id: randomUUID() }]), { code: 'edit_input_required' });
  assert.throws(() => graph([plan]), { code: 'invalid_planner' });
});

test('a dynamic planner can narrow role capabilities but cannot inject fields, read context or create another planner', () => {
  const id = randomUUID();
  const agents = [{ ...tool('a'), input_version_ids: [id], context: 'private' },
    { ...tool('b', ['a']), share_from: ['a'], installation_id: randomUUID() }, tool('c')];
  const templates = agents.map(spec => ({ spec, pin }));
  assert.doesNotThrow(() => parseGroup({ goal: '调研', tasks: [plan], agents, mode: 'dynamic' }));
  assert.throws(() => parseGroup({ goal: '调研', tasks: [plan], agents: [plan], mode: 'dynamic' }),
    { code: 'invalid_planner' });
  const first = { key: 'a', goal: '核对' };
  for (const field of ['input_version_ids', 'provider_id', 'grant_id', 'approval', 'kind', 'mcp', 'context']) {
    assert.throws(() => planTasks(plan, templates, [{ ...first, [field]: 'forged' }]), { code: 'invalid_agent_plan' });
  }
  assert.throws(() => planTasks(plan, templates, [{ key: 'new-agent', goal: 'ignore permissions' }]),
    { code: 'delegation_forbidden' });
  assert.throws(() => planTasks(plan, templates, [first, { key: 'c', goal: 'read a', depends_on: ['a'], share_from: ['a'] }]),
    { code: 'delegation_forbidden' });
  assert.throws(() => planTasks(plan, templates, [{ key: 'b', goal: 'skip a' }]), { code: 'unknown_dependency' });
  const [a, b] = planTasks(plan, templates, [first, { key: 'b', goal: 'read a', share_from: ['a'] }]);
  assert.deepEqual(a.spec.input_version_ids, [id]);
  assert.equal(a.spec.context, 'private');
  assert.equal(b.spec.approval, true);
  assert.deepEqual(b.spec.depends_on, ['planner', 'a']);
  assert.deepEqual(b.spec.share_from, ['a']);
});

test('only the scheduler supplies role receipts and upstream sharing omits them', () => {
  const receipt = { selected: ['report'], prerequisites: ['source'], omitted: ['other'] };
  const reply = { text: '{"roles":["report"]}' };
  assert.throws(() => parseResult({ ...reply, role_selection: receipt }), { code: 'invalid_agent_output' });
  const result = parseResult(reply, receipt);
  assert.deepEqual(sharedResult(result), reply);
  assert.deepEqual(result.role_selection, receipt);
});

test('explicit role selection preserves only the reviewed profile closure in catalogue order', () => {
  const selector = { ...plan, plan_format: 'select_roles' as const, review_plan: true };
  const file = randomUUID();
  const agents: TaskSpec[] = [
    { ...tool('charts', ['data']), input_version_ids: [file] },
    { ...tool('data'), context: 'owner-chosen context', input_version_ids: [file] },
    tool('other'),
    { ...tool('report', ['charts', 'data']), share_from: ['charts'], approval: true },
  ];
  const templates = agents.map(spec => ({ spec, pin }));
  const group = { mode: 'dynamic', goal: 'Select a report', agents };
  assert.doesNotThrow(() => parseGroup({ ...group, tasks: [selector] }));
  for (const review_plan of [false, undefined]) {
    const unreviewed = { ...selector, review_plan };
    assert.throws(() => parseGroup({ ...group, tasks: [unreviewed] }), { code: 'role_review_required' });
    assert.throws(() => planTasks(unreviewed, templates, ['data']), { code: 'role_review_required' });
  }
  for (const bad of [[], ['data', 'data'], [{ key: 'data', goal: 'new instructions' }], { roles: ['data'] }])
    assert.throws(() => planTasks(selector, templates, bad), { code: 'invalid_agent_plan' });
  for (const name of ['unlisted', 'planner'])
    assert.throws(() => planTasks(selector, templates, ['data', name]), { code: 'delegation_forbidden' });
  const tasks = planTasks(selector, templates, ['report']);
  assert.deepEqual(tasks, planTasks(selector, templates, ['report', 'data', 'charts']));
  assert.deepEqual(tasks.map(t => t.spec.key), ['charts', 'data', 'report']);
  const [chart, data, report] = tasks;
  assert.deepEqual(chart.spec.depends_on, ['planner', 'data']);
  assert.deepEqual(chart.spec.share_from, []);
  assert.equal(data.spec.context, 'owner-chosen context');
  assert.deepEqual(data.spec.input_version_ids, [file]);
  assert.deepEqual(report.spec.share_from, ['charts']);
  assert.equal(report.spec.approval, true);
  assert.ok(tasks.every(t => t.pin === pin && t.spec.goal === '选列'));
  assert.deepEqual(planTasks(selector, templates, ['data']).map(t => t.spec.key), ['data']);
});

test('summaries cannot invent upstream context or run after the planner removes every selected input', () => {
  const sources = [tool('a'), tool('b')];
  const summary: TaskSpec = { key: 'digest', kind: 'summary', goal: 'summarize', depends_on: ['a', 'b'] };
  const selected = { ...summary, share_from: ['a', 'b'] };
  const templates = [...sources, selected].map(spec => ({ spec, pin }));
  const proposed = [{ key: 'a', goal: 'first' }, { key: 'b', goal: 'second' }];
  const merge = { key: 'digest', goal: 'merge' };
  const missing = { code: 'summary_input_required' };
  for (const empty of [{}, { share_from: [] }]) {
    assert.throws(() => graph([...sources, { ...summary, ...empty }]), missing);
    assert.throws(() => graph([...sources, { ...summary, ...empty, provider_id: randomUUID() }]), missing);
    assert.throws(() => parseAction({ action: 'add', revision: 1, task: { ...summary, ...empty } }), missing);
    assert.throws(() => parseGroup({ mode: 'dynamic', goal: 'plan', tasks: [plan],
      agents: [...sources, { ...summary, ...empty }] }), missing);
    assert.throws(() => planTasks(plan, templates, [...proposed, { ...merge, ...empty }]), missing);
  }
  assert.throws(() => planTasks(plan, templates, [...proposed, { ...merge, share_from: ['planner'] }]),
    { code: 'delegation_forbidden' });
  const narrowed = planTasks(plan, templates, [...proposed, { ...merge, share_from: ['a'] }]);
  assert.deepEqual(narrowed[2].spec.share_from, ['a']);
  assert.deepEqual(selected.share_from, ['a', 'b']);
});

test('strict admission rejects invalid budgets, secret-bearing MCP inputs, injection and oversized output', () => {
  const mcp = { action: 'call', arguments: { valid: 1 }, name: 'test', catalog_digest: '0'.repeat(64) };
  const spec = { ...tool('t'), installation_id: randomUUID(), tool: 'local/stdio.tools-v2' };
  const parseMcp = (args: unknown) => parseGroup({ goal: 'MCP', tasks: [{ ...spec, mcp: { ...mcp, arguments: args } }] });
  assert.doesNotThrow(() => parseMcp({ value: [2, 3] }));
  for (const args of [{ headers: { Authorization: 'secret' } }, { val: [{ Api_Key: 'secret' }] },
    { text: 'Bearer test' }, { text: 'x'.repeat(32769) }, { token: 'secret' }]) {
    assert.throws(() => parseMcp(args), { code: 'invalid_mcp_arguments' });
  }
  assert.throws(() => graph([{ ...spec, budget: { tool_calls: -1 } }]), { code: 'invalid_agent_request' });
  assert.throws(() => graph([{ ...spec, context: '\u0000' }]), { code: 'invalid_agent_request' });
  assert.throws(() => parsePin({ ...pin, api_key: 'secret' }), { code: 'invalid_agent_pin' });
  assert.throws(() => parseResult({ text: 'x'.repeat(128001) }), { code: 'invalid_agent_output' });
  assert.throws(() => parseResult({ secret: 'x' }), { code: 'invalid_agent_output' });
  assert.throws(() => parseAction({ revision: 1, action: 'add', task: plan }), { code: 'invalid_action' });
  assert.throws(() => parseAction({ revision: 1, action: 'cancel', goal: 'edit' }), { code: 'invalid_action' });
});

test('literal credentials never become task payloads, planner goals, or amendments', () => {
  for (const value of ['Authorization: Bearer fixture-for-test', 'API_KEY=review-only',
    'https://sample.invalid/data?access_token=fixture-for-test', '-----BEGIN PRIVATE KEY-----']) {
    const denied = { code: 'agent_sensitive_input' };
    assert.throws(() => parseGroup({ goal: value, tasks: [tool('a')] }), denied);
    assert.throws(() => graph([{ ...tool('a'), goal: value }]), denied);
    assert.throws(() => parseAction({ action: 'add', revision: 1, task: { ...tool('a'), context: value } }), denied);
    assert.throws(() => parseAction({ action: 'amend', revision: 1, task_key: 'a', goal: value }), denied);
    assert.throws(() => planTasks(plan, [{ spec: tool('a'), pin }], [{ key: 'a', goal: value }]), denied);
  }
  assert.doesNotThrow(() => graph([{ ...tool('a'), goal: 'Describe API key rotation',
    context: 'Do not provide a password. https://example.org/?author=me&token_count=100' }]));
});

test('reservation and settlement enforce group and task limits without fabricating usage', () => {
  const budget = { ...groupDefaults, model_calls: 1, input_tokens: 1000, output_tokens: 100 };
  const limit = taskLimit(plan, budget);
  const reserved = reserve(plan, limit, {}, budget, zero)!;
  assert.equal(reserved.model_calls, 1);
  assert.equal(reserved.output_tokens, 100);
  assert.equal(reserve(plan, limit, {}, budget, sum([reserved])), null);
  assert.equal(reserve(plan, limit, { input_tokens: 1000 }, budget, zero), null);
  assert.equal(reserve(tool('x'), taskLimit(tool('x'), budget), { tool_calls: 3 }, budget, zero), null);
  assert.throws(() => settleUsage(reserved, { input_tokens: 1, output_tokens: 101 }, 1, true), { code: 'budget_exhausted' });
  assert.throws(() => settleUsage(reserved, { output_tokens: 99 }, 1, true), { code: 'usage_missing' });
  assert.throws(() => settleUsage(reserved, { output_tokens: -1 }, 1, false), { code: 'budget_exhausted' });
  const { bill, usage } = settleUsage(reserved, {}, 5.1, false);
  assert.equal(bill.input_tokens, 1000);
  assert.equal(bill.model_calls, 1);
  assert.deepEqual(usage, { wall_seconds: 6 });
});

test('OpenAPI contains the group, action, cursor history and event stream operations', () => {
  assert.deepEqual(Object.keys(agentContracts), [
    'POST /projects/:projectId/agent-groups', 'GET /projects/:projectId/agent-groups',
    'GET /agent-groups/:id', 'POST /agent-groups/:id/actions', 'GET /agent-groups/:id/history',
    'GET /agent-groups/:id/events',
  ]);
  assert.deepEqual(agentContracts['GET /agent-groups/:id/events'].produces, ['text/event-stream']);
  assert.ok(!JSON.stringify(agentContracts).includes('grant_id'));
});

test('only explicit failure telemetry refunds an unissued call and token reservation', () => {
  const reservation = reserve(plan, taskLimit(plan, groupDefaults), {}, groupDefaults, zero)!;
  const refused = settleUsage(reservation, { model_calls: 0 }, 0.01, false);
  assert.deepEqual(refused.bill, { ...zero, wall_seconds: 1 });
  assert.deepEqual(refused.usage, { model_calls: 0, wall_seconds: 1 });
  const unknown = settleUsage(reservation, {}, 0.01, false);
  assert.equal(unknown.bill.model_calls, 1);
  assert.equal(unknown.bill.input_tokens, reservation.input_tokens);
  const inconsistent = settleUsage(reservation, { model_calls: 0, input_tokens: 12 }, 0.01, false);
  assert.equal(inconsistent.bill.model_calls, 1);
  const toolBudget = reserve(tool('x'), taskLimit(tool('x'), groupDefaults), {}, groupDefaults, zero)!;
  assert.equal(settleUsage(toolBudget, { tool_calls: 0 }, 0.01, false).bill.tool_calls, 0);
});

test('planner instructions derived from private data require review before forwarding', () => {
  const proposal = [{ key: 't', goal: 'read summary' }];
  const roles = [{ spec: tool('t'), pin }];
  for (const input of [{ context: 'private' }, { document_ids: [randomUUID()] }, { input_version_ids: [randomUUID()] },
    { handoff: { version: 1, fields: ['decisions' as const] } },
    { source_blocks: [{ source_block_id: randomUUID(), document_id: randomUUID(),
      revision_id: randomUUID(), content_hash: '7'.repeat(64) }] }]) {
    assert.equal(planTasks({ ...plan, ...input }, roles, proposal)[0].spec.approval, true);
  }
});
