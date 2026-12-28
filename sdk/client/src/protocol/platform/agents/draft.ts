import type { components } from '../../../domain/reading.generated.js';
type Version = components['schemas']['Version'];
import type { AgentBudget, AgentOptions, TaskSpec, ToolOption } from './contracts.js';

export type Draft = {
  key: string;
  kind: TaskSpec['kind'];
  provider: string;
  providerRevision: string;
  planFormat: NonNullable<TaskSpec['plan_format']> | '';
  reviewPlan: boolean;
  skill: NonNullable<TaskSpec['skill']> | null;
  modelTools: NonNullable<TaskSpec['model_tools']>;
  binding: ToolOption | null;
  goal: string;
  dependencies: string[];
  share: string[];
  files: Version[];
  documents: string[];
  blocks: NonNullable<TaskSpec['source_blocks']>;
  handoff: NonNullable<TaskSpec['handoff']> | null;
  edit: string;
  output: string;
  approval: boolean;
  context: string;
  sourceFormat: { bom: boolean; newline: string; version: string } | null;
  budget: Partial<AgentBudget>;
};
export const dimensions = [
  { key: 'model_calls', label: '模型调用次数', max: 128 },
  { key: 'tool_calls', label: '工具调用次数', max: 256 },
  { key: 'input_tokens', label: '输入 token', max: 4_000_000 },
  { key: 'output_tokens', label: '输出 token', max: 512_000 },
  { key: 'wall_seconds', label: '时限（秒）', max: 86_400 },
] as const;

export const editable = (kind: string) => ['md', 'markdown', 'draft'].includes(kind);
export function toolControls(binding: ToolOption | null) {
  const plugin = !!binding?.installation_id;
  const writing = !plugin && binding?.tool === 'writing.revise';
  const search = !plugin && binding?.tool === 'library.search';
  const canRevise = writing || !!(plugin && !binding.stdio && binding.inputs.length &&
    binding.outputs.length === 1 && ['md', 'markdown'].includes(binding.output_kind));
  return { writing, search, canRevise };
}

// HTML textareas expose LF regardless of the original file. Only apply the
// formatting of the specific version the user chose to load.
export function revisionText(raw: string, version: string) {
  if (raw.length > 16384) throw new Error('本工具的替换全文上限为 16384 字符。');
  const separators = new Set(raw.match(/\r\n?|\n/g));
  if (separators.size > 1) throw new Error('原文混用了多种换行符。请在能保留原始换行的编辑器中修改。');
  const bom = raw.startsWith('\ufeff');
  const newline = separators.values().next().value ?? '\n';
  return { context: raw.slice(bom ? 1 : 0).replace(/\r\n?/g, '\n'), sourceFormat: { bom, newline, version } };
}

export const firstKind = (options: AgentOptions) => options.models.length ? 'model' : 'tool';
export const label = (key: string) => /^a[0-9]+$/.test(key) ? 'Agent ' + key.slice(1) : key === 'planner' ? '协调者' : key;
export const supportedTools = (options: AgentOptions) => options.tools.filter(t => !t.stdio);
export const toolLabel = (b: ToolOption) => b.tool + ' · v' + b.version +
  (b.installation_id ? ' · 插件 ' + b.installation_id.slice(0, 8) : '');
export const bindingKey = (b: ToolOption) => JSON.stringify([b.tool, b.version, b.installation_id ?? null]);

export function draft(key: string, kind: Draft['kind'], overrides: Partial<Draft> = {}): Draft {
  return { key, kind, provider: '', providerRevision: '', planFormat: '', reviewPlan: true,
    skill: null, modelTools: [], binding: null, goal: '', dependencies: [], share: [], files: [],
    documents: [], blocks: [], handoff: null, edit: '', output: '', approval: false, context: '', sourceFormat: null, budget: {}, ...overrides };
}

// Mandatory review never overwrites the user's preference for full plans.
export const shouldReviewPlan = (task: Draft) => task.planFormat === 'select_roles' || task.reviewPlan;

export function nextKey(tasks: { key: string }[]) {
  const used = new Set(tasks.map(t => t.key));
  let next = 1;
  while (used.has('a' + next)) next++;
  return 'a' + next;
}

/** Project tool bindings are never manufactured in the browser. */
export function builtin(options: AgentOptions, tool: string) {
  return supportedTools(options).find(row => row.tool === tool &&
    row.environment === 'local' && row.version === '1' && !row.installation_id);
}

export function research(options: AgentOptions) {
  const find = (tool: string) => builtin(options, tool);
  const search = find('library.search'), process = find('csv.stats'), chart = find('plot_csv'), report = find('research.report');
  if (!search || !process || !chart || !report) return null;
  return [
    draft('a1', 'tool', { binding: search }),
    draft('a2', 'tool', { binding: process, goal: '汇总选定数据中的数值。' }),
    draft('a3', 'tool', { binding: chart, goal: '绘制 CSV 折线图。', dependencies: ['a2'] }),
    draft('a4', 'tool', { binding: report, goal: '引用上游结果，汇编研究报告。', approval: true,
      dependencies: ['a1', 'a2', 'a3'], share: ['a1', 'a2', 'a3'] }),
    draft('a5', 'summary', { goal: '核对并汇总报告与数据。', dependencies: ['a2', 'a4'], share: ['a2', 'a4'] }),
  ];
}

export function toSpec(task: Draft, fallback = '', groupBudget: Partial<AgentBudget> = {}): TaskSpec {
  const { kind, binding, provider, files, edit, documents, goal, sourceFormat, dependencies, share, budget } = task;
  const { writing, search, canRevise } = toolControls(binding);
  let context = task.context;
  if (writing && sourceFormat) {
    if (sourceFormat.version !== edit) throw new Error('编辑基线已变更，请重新载入。');
    context = (sourceFormat.bom ? '\ufeff' : '') + context.replace(/\r\n?|\n/g, sourceFormat.newline);
    if (context.length > 16384) throw new Error('保留原始换行后超过 16384 字符，请缩短新版全文。');
  }
  const name = label(task.key) + ' · ';
  const instruction = goal.trim() || fallback.trim();
  if (!instruction) throw new Error(name + '请填写任务目标。');
  if ((kind === 'model' || kind === 'plan') && !provider) throw new Error(name + '请选择已授权的模型。');
  if (provider && !task.providerRevision) throw new Error(name + '请重新核对模型修订。');
  if ((task.handoff || task.blocks.length) && !provider) throw new Error(name + '选择上下文前请指定模型。');
  if (task.blocks.length && (documents.length || task.modelTools.includes('library.search')))
    throw new Error(name + '请在固定原文块和检索资料之间选择一种授权。');
  if (task.skill && (kind !== 'model' || task.modelTools.length || (budget.tool_calls ?? 1) < 1))
    throw new Error(name + '文本技能须独占一次工具加载，不能同时授权按需工具。');
  if (task.modelTools.length) {
    if (kind !== 'model' || edit) throw new Error(name + '只读工具不能用于修改提案。');
    if (task.modelTools.includes('library.search') !== !!documents.length) throw new Error(name + '请为检索选择书架资料。');
    if (task.modelTools.includes('csv.stats') && (files.length !== 1 || files[0]?.kind !== 'csv'))
      throw new Error(name + '请选择一个 CSV 输入版本。');
    const required = task.modelTools.length;
    if ([budget, groupBudget].some(limit => (limit.model_calls ?? 2) < 2 || (limit.tool_calls ?? required) < required))
      throw new Error(name + '请为任务和任务组至少预留 2 次模型调用和 ' + required + ' 次工具调用。');
  }
  if (kind === 'tool' && !binding) throw new Error(name + '请选择工具和执行环境。');
  if (search && !documents.length) throw new Error(name + '请选择书架资料。');
  if (writing && (!edit || !context.trim())) throw new Error(name + '请选择编辑基线并填写新版全文。');
  if (kind === 'tool' && edit && !canRevise) throw new Error(name + '此工具不能提交修改提案。');
  if (kind === 'tool' && documents.length && !search) throw new Error(name + '此工具不能读取书架资料。');
  if (edit && !files.some(f => f.id === edit && editable(f.kind) && f.byte_size <= 524288)) {
    throw new Error(name + '编辑基线必须是所选的 Markdown 输入，最大 512 KiB。');
  }
  if (binding && !share.length && binding.inputs.length && (files.length !== binding.inputs.length ||
      (!binding.installation_id && binding.inputs.some((input, i) => input !== files[i]?.kind)))) {
    throw new Error(name + '请依次提供输入版本（' + binding.inputs.join('、') + '）。');
  }
  if (kind === 'summary' && !share.length) throw new Error(name + '汇总需要明确共享的上游结果。');
  return {
    key: task.key, kind, goal: instruction,
    ...(provider && { provider_id: provider, expected_provider_revision_id: task.providerRevision }),
    ...(kind === 'plan' && { review_plan: shouldReviewPlan(task), ...(task.planFormat && { plan_format: task.planFormat }) }),
    ...(task.skill && { skill: task.skill }),
    ...(task.modelTools.length && { model_tools: task.modelTools }),
    ...(!edit && task.output && (kind === 'model' || kind === 'summary') && { output_kind: task.output }),
    ...(binding && {
      tool: binding.tool, version: binding.version, environment: binding.environment,
      ...(binding.output_kind && { output_kind: binding.output_kind }),
      ...(binding.installation_id && { installation_id: binding.installation_id }),
    }),
    ...(files.length && { input_version_ids: files.map(f => f.id) }),
    ...(edit && { edit_version_id: edit }),
    ...(documents.length && { document_ids: documents }),
    ...(task.blocks.length && { source_blocks: task.blocks }),
    ...(task.handoff && { handoff: task.handoff }),
    ...(context && { context }),
    ...(dependencies.length && { depends_on: dependencies }),
    ...(share.length && { share_from: share }),
    ...(Object.keys(budget).length && { budget }),
    approval: !!(task.approval || task.skill || binding?.installation_id || edit),
  };
}
