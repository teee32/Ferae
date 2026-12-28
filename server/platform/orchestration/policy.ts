import { z } from 'zod';
import { HttpError } from '../../errors.js';
import { memoryRequest } from '../../memory/schema.js';
import { validTaskJson } from '../../research/task-json.js';
import { hasLiteralCredential, safeStdioArgument } from '../execution/credentials.js';
import type { AgentGroupInput, AgentPin, AgentResult, TaskSpec } from './types.js';

import { maxTasks, taskKey, validateGraph } from '../../workbench/graph.js';
export { maxDepth, maxTasks } from '../../workbench/graph.js';
export const maxAttempts = 5;
const uuid = z.uuid().toLowerCase();
const key = z.string().regex(taskKey);
const goal = z.string().trim().min(1).max(4000);
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.+:@/-]{0,127}$/);
const unique = (items: string[]) => new Set(items).size === items.length;
const keys = z.array(key).max(maxTasks).refine(unique);
const versions = z.array(uuid).max(64).refine(unique);
export const budgetSchema = z.strictObject({
  model_calls: z.int().min(0).max(128),
  tool_calls: z.int().min(0).max(256),
  input_tokens: z.int().min(0).max(4_000_000),
  output_tokens: z.int().min(0).max(512_000),
  wall_seconds: z.int().min(1).max(86_400),
});

const mcp = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({
    action: z.literal('call'),
    name: z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/),
    catalog_digest: z.string().regex(/^[a-f0-9]{64}$/),
    arguments: z.record(z.string(), z.unknown()),
  }),
]);

export const skillRequest = z.strictObject({
  installation_id: uuid, package_id: uuid, grant_revision: z.int().min(0).max(2147483647),
  name: z.string().min(1).max(256),
  arguments: z.array(z.string().max(500)).max(16).optional(),
});
export const skillSelection = skillRequest.extend({ sha256: z.string().regex(/^[a-f0-9]{64}$/) });

export const specSchema = z.strictObject({
  key,
  goal,
  kind: z.enum(['model', 'tool', 'summary', 'plan']),
  provider_id: uuid.optional(),
  memory: memoryRequest.optional().describe(
    'Private background for this text model only. Select per node in static graphs. Replies cannot be published or shared downstream.'),
  expected_provider_revision_id: uuid.optional(),
  plan_format: z.enum(['json_schema', 'select_roles']).optional(),
  review_plan: z.boolean().optional(),
  model_tools: z.array(z.enum(['library.search', 'csv.stats'])).min(1).max(2).refine(unique).optional(),
  skill: skillSelection.optional(),
  tool: identifier.optional(),
  version: identifier.optional(),
  environment: identifier.optional(),
  output_kind: identifier.optional(),
  installation_id: uuid.optional(),
  mcp: mcp.optional(),
  depends_on: keys.optional(),
  share_from: keys.optional(),
  input_version_ids: versions.optional(),
  document_ids: z.array(uuid).max(16).refine(unique).optional(),
  source_blocks: z.array(z.strictObject({
    source_block_id: uuid, document_id: uuid, revision_id: uuid, content_hash: z.string().regex(/^[a-f0-9]{64}$/),
  })).min(1).max(8).refine(items => unique(items.map(b => b.source_block_id))).optional(),
  handoff: z.strictObject({
    version: z.int().positive().max(2147483647),
    fields: z.array(z.enum(['decisions', 'todos'])).min(1).max(2).refine(unique),
  }).optional(),
  edit_version_id: uuid.optional(),
  approval: z.boolean().optional(),
  approval_id: uuid.optional(),
  budget: budgetSchema.partial().optional(),
  context: z.string().max(16_384).optional(),
});
export const groupSchema = z.strictObject({
  goal,
  mode: z.enum(['graph', 'dynamic']).optional(),
  max_concurrency: z.int().min(1).max(8).optional(),
  budget: budgetSchema.partial().optional(),
  tasks: z.array(specSchema).min(1).max(maxTasks),
  agents: z.array(specSchema).max(maxTasks - 1).optional(),
});
export const actionSchema = z.strictObject({
  revision: z.int().positive().max(2_147_483_647),
  action: z.enum(['pause', 'resume', 'cancel', 'retry', 'approve', 'amend', 'add']),
  task_key: key.optional(),
  goal: goal.optional(),
  task: specSchema.optional(),
});

const proposalSchema = z.strictObject({ key, goal, depends_on: keys.optional(), share_from: keys.optional() });
const pinSchema = z.strictObject({
  provider_revision_id: uuid.optional(),
  installation_digest: z.string().max(128).optional(),
  skill_binding: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  frontend_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  package_id: identifier.optional(),
  plugin_revision: z.int().nonnegative().optional(),
  grant_id: uuid.optional(),
  idempotent: z.boolean(),
  external: z.boolean(),
});
const hostResult = z.strictObject({
  text: z.string().max(128_000).optional(),
  citations: z.array(z.strictObject({
    source_block_id: uuid, document_id: uuid, revision_id: uuid, quote: z.string().max(2400),
    locator: z.record(z.string(), z.unknown()),
  })).max(32).optional(),
  artifact_id: uuid.optional(),
  version_id: uuid.optional(),
  version_ids: versions.optional(),
  proposal_id: uuid.optional(),
});
const roleReceipt = z.strictObject({ selected: keys, prerequisites: keys, omitted: keys });
export const resultSchema = hostResult.extend({ role_selection: roleReceipt.optional() });

export function invalid(code: string, message: string): never {
  throw new HttpError(400, code, message);
}

export function parse<T>(schema: z.ZodType<T>, body: unknown, code = 'invalid_agent_request'): T {
  if (!validTaskJson(body)) invalid(code, '任务包含无效字符或嵌套过深');
  const parsed = schema.safeParse(body);
  if (!parsed.success) invalid(code, '任务字段或数值范围有误');
  return parsed.data;
}

export function requireSummaryInput(task: TaskSpec) {
  if (task.kind === 'summary' && !task.share_from?.length)
    invalid('summary_input_required', '汇总需要明确共享的上游结果');
}

export function requestsMemory(task: TaskSpec) {
  // An empty options object is equivalent to omission, not consent to
  // apply a personal default to every member of a team.
  return task.memory?.mode === 'auto' || task.memory?.mode === 'selected' || !!task.memory?.agent_id;
}

// Even a summary without a model can publish raw upstream text. Only an
// ordinary, private model reply may contain user or agent memory.
export function privateTextModel(task: TaskSpec) {
  return task.kind === 'model' && !!task.provider_id && !task.model_tools && !task.skill &&
    !task.edit_version_id && !task.output_kind && !task.tool && !task.installation_id && !task.mcp;
}

export function rejectMemoryTransfer(): never {
  invalid('context_forbidden', '个人记忆仅限静态图中不向下游共享结果的私有纯文本模型节点');
}

// Keep identifiable secrets out of goals and drafts, even when a planner
// supplied them after the initial group was checked. Never echo the value.
function checkInstruction(text: string | undefined) {
  if (text && hasLiteralCredential(text))
    invalid('agent_sensitive_input', '任务说明或上下文包含疑似凭据，请移除后通过凭据管理授权');
}

export function checkSkillInput(skill: z.infer<typeof skillRequest>) {
  checkInstruction(skill.name);
  for (const argument of skill.arguments ?? []) checkInstruction(argument);
}

export function parseSpec(input: unknown): TaskSpec {
  const task = parse(specSchema, input);
  if (requestsMemory(task) && !privateTextModel(task)) rejectMemoryTransfer();
  checkInstruction(task.goal);
  checkInstruction(task.context);
  if (task.approval_id && (task.kind !== 'tool' || !task.input_version_ids?.length || task.mcp ||
      task.share_from?.length || task.edit_version_id || task.context || task.document_ids?.length ||
      (!task.installation_id && !['csv.stats', 'plot_csv', 'markdown_note'].includes(task.tool ?? ''))))
    invalid('invalid_agent_approval', '执行审批仅适用于输入版本固定且只创建一份新产物的工具');
  if (task.skill) {
    checkSkillInput(task.skill);
    if (task.kind !== 'model' || task.model_tools || !task.approval)
      invalid('invalid_agent_skill', '仅可为单独批准且不调用其他工具的模型节点选择文本技能');
  }
  if (task.plan_format && task.kind !== 'plan')
    invalid('unexpected_plan_format', '仅协调模型可以请求结构化计划');
  if (task.review_plan !== undefined && task.kind !== 'plan')
    invalid('unexpected_plan_review', '仅协调者可以设置派发前计划复核');
  if (task.plan_format === 'select_roles' && !task.review_plan)
    invalid('role_review_required', '只选角色时必须先复核完整计划');
  if (task.expected_provider_revision_id && !task.provider_id)
    invalid('provider_required', '固定模型修订需要选择模型');
  if ((task.source_blocks || task.handoff) && !task.provider_id)
    invalid('provider_required', '选择原文块或项目交接需要指定模型');
  if (task.source_blocks && (task.document_ids?.length || task.model_tools?.includes('library.search')))
    invalid('ambiguous_source_scope', '请在固定原文块与允许检索资料之间选择一种授权');
  requireSummaryInput(task);
  if ((task.kind === 'model' || task.kind === 'plan') && !task.provider_id)
    invalid('provider_required', '请选择已授权的模型');
  if (task.model_tools) {
    if (task.kind !== 'model' || task.edit_version_id)
      invalid('unexpected_tool', '只读模型工具仅限非编辑模型节点');
    if (task.model_tools.includes('library.search') !== !!task.document_ids?.length)
      invalid('model_source_required', '按需检索须明确选择至少一份资料，其他只读工具不能读取资料');
    if (task.model_tools.includes('csv.stats') && task.input_version_ids?.length !== 1)
      invalid('model_csv_required', '按需统计须明确选择一个 CSV 版本');
  }
  if (task.kind === 'tool' && task.provider_id)
    invalid('unexpected_provider', '确定性工具不使用模型');
  if (task.kind === 'tool' && !task.tool) invalid('tool_required', '请选择工具');
  if (task.kind !== 'tool' && (task.tool || task.installation_id || task.mcp))
    invalid('unexpected_tool', '只有工具任务可绑定插件和工具');
  if (task.edit_version_id && !task.input_version_ids?.includes(task.edit_version_id))
    invalid('edit_input_required', '编辑基线必须在所选输入版本内');
  if (task.mcp && (!task.installation_id || Buffer.byteLength(JSON.stringify(task.mcp)) > 32_768
    || (task.mcp.action === 'call' && !safeStdioArgument(task.mcp.arguments))))
    invalid('invalid_mcp_arguments', '请选择已授权插件，移除密钥字段并检查参数大小');
  return task;
}

export function checkGraph(tasks: TaskSpec[]) {
  const shared = new Set(tasks.flatMap(task => task.share_from ?? []));
  if (tasks.some(task => requestsMemory(task) && shared.has(task.key))) rejectMemoryTransfer();
  return validateGraph(tasks, invalid);
}

export function parseGroup(input: unknown): AgentGroupInput {
  const group = parse(groupSchema, input);
  checkInstruction(group.goal);
  if (Buffer.byteLength(JSON.stringify(group)) > 512 * 1024) invalid('group_too_large', '任务组内容过大');
  for (const task of [...group.tasks, ...group.agents ?? []]) parseSpec(task);
  if (group.mode === 'dynamic') {
    if (group.agents?.some(requestsMemory)) rejectMemoryTransfer();
    if (group.tasks.length !== 1 || group.tasks[0].kind !== 'plan' || !group.agents?.length
      || group.agents.some(agent => agent.kind === 'plan'))
      invalid('invalid_planner', '动态任务需要一位协调者和至少一位独立执行者');
    if (group.tasks[0].depends_on?.length) invalid('invalid_planner', '协调者不能依赖尚未派发的任务');
    checkGraph([...group.tasks, ...group.agents]);
  } else {
    if (group.agents?.length || group.tasks.some(task => task.kind === 'plan'))
      invalid('invalid_planner', '确定性任务图中不能追加规划者');
    checkGraph(group.tasks);
  }
  return group;
}

export function parseAction(input: unknown) {
  const action = parse(actionSchema, input);
  checkInstruction(action.goal);
  if ((action.action === 'add') !== !!action.task || (action.action === 'amend') !== !!action.goal
    || (['approve', 'amend'].includes(action.action) && !action.task_key)
    || (action.action === 'add' && (action.task_key || action.task?.kind === 'plan')))
    invalid('invalid_action', '操作与任务字段不匹配');
  if (action.task) parseSpec(action.task);
  return action;
}

export interface Prepared {
  spec: TaskSpec;
  pin: AgentPin;
}

export function parsePin(input: unknown): AgentPin {
  return parse(pinSchema, input, 'invalid_agent_pin');
}

export function parseResult(input: unknown, receipt?: AgentResult['role_selection']): AgentResult {
  // An adapter cannot supply its own record of the scheduler's decision.
  const result: AgentResult = parse(hostResult, input, 'invalid_agent_output');
  if (receipt) result.role_selection = parse(roleReceipt, receipt, 'invalid_agent_plan');
  if (Buffer.byteLength(JSON.stringify(result)) > 256 * 1024)
    invalid('invalid_agent_output', '任务结果过大，请保存为产物');
  return result;
}

export function sharedResult(source: AgentResult) {
  const result = structuredClone(source);
  // Even an explicit handoff of the planner's reply does not include the
  // owner's review metadata (including the keys of unselected profiles).
  delete result.role_selection;
  return result;
}

export function parseProposals(input: unknown) {
  return parse(z.array(proposalSchema).min(1).max(maxTasks - 1), input, 'invalid_agent_plan');
}

// In this opt-in mode a turn can only select existing tasks. Use the user's
// original graph, including all required predecessors, never model-authored
// instructions or permissions. Dispatch is blocked until the expanded plan
// is reviewed, including each separate result-sharing edge.
function selectRoles(planner: TaskSpec, templates: Prepared[], input: unknown) {
  if (!planner.review_plan) invalid('role_review_required', '只选角色时必须先复核完整计划');
  const selected = parse(z.array(key).min(1).max(maxTasks - 1).refine(unique), input, 'invalid_agent_plan');
  const available = new Map(templates.map(({ spec }) => [spec.key, spec]));
  const chosen = new Set(selected);
  for (const name of chosen) {
    const spec = available.get(name);
    if (!spec || spec.kind === 'plan') invalid('delegation_forbidden', '规划超出了可派发角色范围');
    for (const parent of spec.depends_on ?? []) if (parent !== planner.key) chosen.add(parent);
  }
  return templates.filter(({ spec }) => chosen.has(spec.key))
    .map(({ spec: { key, goal, depends_on, share_from } }) => ({ key, goal, depends_on, share_from }));
}

/** A model can propose instructions and ordering. It cannot change pinned
 * capabilities or manufacture a new context transfer between two agents. */
export function planTasks(planner: TaskSpec, templates: Prepared[], input: unknown): Prepared[] {
  const proposals = planner.plan_format === 'select_roles'
    ? selectRoles(planner, templates, input) : parseProposals(input);
  const tasks = proposals.map(proposal => {
    checkInstruction(proposal.goal);
    const template = templates.find(t => t.spec.key === proposal.key);
    if (!template || proposal.share_from?.some(name => !template.spec.share_from?.includes(name)))
      invalid('delegation_forbidden', '规划超出了可派发角色或上下文范围');
    const { spec, pin } = template;
    const depends = new Set([planner.key, ...spec.depends_on ?? [], ...proposal.depends_on ?? []]);
    const task: TaskSpec = {
      ...spec,
      goal: proposal.goal,
      depends_on: [...depends],
      share_from: proposal.share_from ?? [],
      // The planner can encode task input in its proposal text. Require a
      // human check before forwarding instructions derived from private data.
      approval: !!(spec.approval || spec.edit_version_id || spec.installation_id || spec.mcp || spec.skill
        || planner.context || planner.source_blocks || planner.handoff || planner.document_ids?.length || planner.input_version_ids?.length),
    };
    // Omitting share_from narrows the proposed transfer to nothing. Never
    // silently restore every grant from a summary's original template.
    requireSummaryInput(task);
    return { spec: task, pin };
  });
  checkGraph([planner, ...tasks.map(t => t.spec)]);
  return tasks;
}
