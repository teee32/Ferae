import type { operations } from '../../../generated-api.js';
type Provider = { id: string; purpose: string; revision_id: string };

export type Diagram = operations['get_projects__projectId_visual_workflows__id']['responses'][200]['content']['application/json'];
export type Library = operations['get_projects__projectId_visual_workflows']['responses'][200]['content']['application/json'];
export type Capabilities = operations['get_providers__id_capabilities']['responses'][200]['content']['application/json'];
export type ExternalRun = operations['get_runs__id']['responses'][200]['content']['application/json'];
export type Launch = operations['post_projects__projectId_visual_workflows_runs']['requestBody']['content']['application/json'];
export type Reviews = operations['get_jobs__id_visual_workflow']['responses'][200]['content']['application/json'];
export type Memories = operations['get_projects__projectId_workflow_memory']['responses'][200]['content']['application/json'];
export type Memory = Memories['items'][number];
export type Graph = Diagram['visual'];
export type Step = Graph['nodes'][number];
export type Op = Step['op'];
export type Kind = Op['kind'];
export type Binding = Launch['bindings'][number];
export type Draft = Pick<Diagram, 'name' | 'visual'> & Partial<Pick<Diagram, 'id' | 'version'>>;
export interface Context { project: string; base: string; memories: string; canWrite: boolean }
export interface Snapshot {
  id: string;
  status: string;
  project_id: string;
  event_cursor: string;
  payload: Launch & Pick<Diagram, 'name' | 'visual'> & {
    files: Record<string, { document_id: string; revision_id: string; filename: string }>;
    providers: Record<string, string>;
  };
  progress: { stage?: string; node?: string; nodes?: string[]; operation_hash?: string; child?: string;
    preview?: {
      execution_approval?: { mode: 'each' | 'budget'; request_id?: string };
      inputs: { source: string; output: Output }[];
      conditions?: { source: string; required: 'yes' | 'no'; observed: 'yes' | 'no' | null }[];
    } };
  error?: string;
  result?: { published?: { version_id: string } };
}
interface Output {
  skipped?: boolean; value?: number; child_id?: string; report?: string; version_id?: string;
  branch?: 'yes' | 'no'; file_node?: string;
  references?: { entry_id: string; version: number }[];
}
export interface Log {
  seq: number;
  attempt: number;
  status: string;
  reason_code?: string;
  pins: { node: string; reused_from?: string };
  input: unknown;
  output?: Output;
  usage: { wall_ms?: number };
}

// A child can fail after its submission succeeded. Restart it explicitly,
// or use the latest attempt of a failed node in the active parallel batch.
export function failureTarget(job: Pick<Snapshot, 'status' | 'progress'>, logs: Log[]) {
  if (job.status !== 'failed') return;
  const { node, nodes } = job.progress;
  if (node) return node;
  const latest = new Map(logs.map(r => [r.pins.node, r.status]));
  return (nodes ?? [...latest.keys()]).find(id =>
    ['failed', 'timed_out', 'refused'].includes(latest.get(id) ?? '')) ?? nodes?.[0];
}

export interface Recovery {
  prior: Snapshot;
  start: string;
  completed: string[];
}

export function recoveryFor(prior: Snapshot, logs: Log[]): Recovery {
  const start = failureTarget(prior, logs) ?? prior.payload.visual.nodes[0]!.id;
  const failedChild = prior.status === 'failed' && prior.progress.stage === 'waiting_job' ? prior.progress.child : undefined;
  const completed = logs.filter(r => r.status === 'succeeded' && (!failedChild || r.output?.child_id !== failedChild))
    .map(r => r.pins.node);
  return { prior, start, completed };
}

function clearGrant(b: Extract<Binding, { kind: 'executor' }>) {
  const binding = { ...b };
  delete binding.approval_id;
  return binding;
}

export function replaceBinding(list: Binding[], next: Binding, affected: Set<string>): Binding[] {
  return list.map(b => {
    if (b.node === next.node) return next;
    // A fresh input, condition, question or environment can change the
    // operation. A checkbox selected for the old value must not follow it.
    if (next.kind !== 'approval' && affected.has(b.node)) {
      if (b.kind === 'approval') return { ...b, automatic: false };
      if (b.kind === 'executor') return clearGrant(b);
    }
    return b;
  });
}

export function restartBindings({ prior, completed }: Recovery, affected: Set<string>): Binding[] {
  return prior.payload.bindings.map(b => {
    if (b.kind === 'approval') return { ...b, automatic: false };
    if (b.kind !== 'executor' || (!affected.has(b.node) && completed.includes(b.node))) return b;
    // Only replayed ledger inputs retain the historical ID. Never preselect
    // an approval for an operation which can actually dispatch on this run.
    return clearGrant(b);
  });
}

// Resource hooks retain the previous response while refreshing. Only the
// chosen model revision and diagram version can validate the current form.
export function modelIssue(id: string, provider: Provider | undefined, capabilities: Capabilities | null) {
  if (!id) return '';
  if (!provider || provider.id !== id || provider.purpose !== 'chat') return '请选择可用的问答模型';
  if (capabilities?.provider_id !== id) return '正在核对模型能力';
  if (provider.revision_id !== capabilities.revision_id) return '模型连接已更新，请重新打开运行配置';
  return capabilities.tools === true ? '' : '请在「模型与凭据」中确认此版本支持工具调用，或选择其他模型';
}

export function subflowIssue(project: string, binding: Extract<Binding, { kind: 'subflow' }>, diagram: Diagram | null) {
  if (!binding.template_id) return '';
  if (!Number.isInteger(binding.version) || binding.version < 1 || binding.version > 2147483647) return '请输入有效版本号';
  if (diagram?.id !== binding.template_id || diagram.version !== binding.version ||
    diagram.project_id !== project) return '正在核对子流程版本';
  const { nodes, edges } = diagram.visual;
  if (nodes.some(n => !['input', 'tool', 'join'].includes(n.op.kind)) ||
    nodes.filter(n => n.op.kind === 'input').length !== 1 ||
    nodes.filter(n => !edges.some(e => e.source === n.id)).length !== 1) {
    return '子流程只能包含一个数值输入、数值工具和汇合计算，且只有一个出口。请选择其他模板或版本';
  }
  return '';
}

export const labels: Record<Kind, string> = {
  input: '数值输入', file: '项目资料', version: '产物版本', knowledge: '检索知识',
  csv: '汇总 CSV', tool: '数值工具', loop: '限次循环', join: '汇合计算', condition: '条件分支',
  validate: '校验结果', approval: '审批', report: '生成报告', publish: '发布报告',
  agent: '研究 Agent', executor: '授权程序', handoff: '接收协作结果', subflow: '数值子流程',
};
export const kinds = Object.keys(labels) as Kind[];
export const sources: Kind[] = ['input', 'knowledge', 'file', 'version', 'handoff'];
export const actions = {
  sum: '求和', mean: '平均值', min: '最小值', max: '最大值', product: '乘积',
  abs: '绝对值', square: '平方', sqrt: '平方根', round: '取整', add: '加法', multiply: '乘法',
  lte: '不超过', gte: '不低于', eq: '等于', manual: '人工确认', authorized: '允许本次授权后自动通过',
  external: '外部 Agent', group: '协作组',
};
export function describe(op: Op) {
  if (op.kind === 'loop') return actions[op.tool] + ' × ' + op.count;
  if ('tool' in op) return actions[op.tool];
  if ('cmp' in op) return actions[op.cmp];
  if (op.kind === 'approval') return op.mode === 'authorized' ? '运行时授权' : actions[op.mode];
  if (op.kind === 'handoff') return actions[op.source];
  if (op.kind === 'knowledge') return '已确认 · 最多 ' + op.limit + ' 条';
  return ({
    input: '每次填写', file: '锁定资料修订', version: '指定历史版本', report: 'Markdown',
    publish: '共享新版本', agent: '指定资料与模型', executor: '指定工具与环境', subflow: '选择模板版本',
  })[op.kind];
}
export function defaultOp(kind: Kind): Op {
  switch (kind) {
    case 'knowledge': return { kind, limit: 10 };
    case 'csv': case 'join': return { kind, tool: 'sum' };
    case 'tool': return { kind, tool: 'abs' };
    case 'loop': return { kind, count: 3, tool: 'add' };
    case 'condition': case 'validate': return { kind, cmp: 'lte' };
    case 'approval': return { kind, mode: 'manual' };
    case 'handoff': return { kind, source: 'external' };
    default: return { kind };
  }
}
export function sample(mode: 'blank' | 'review' | 'knowledge'): Draft {
  if (mode === 'blank') return { name: '', visual: { nodes: [], edges: [], concurrency: 2 } };
  if (mode === 'knowledge') return {
    name: '项目依据复核',
    visual: {
      concurrency: 2,
      nodes: [
        { id: 'n1', x: 0, y: 120, op: { kind: 'knowledge', limit: 10 } },
        { id: 'n2', x: 210, y: 120, op: { kind: 'condition', cmp: 'gte' } },
        { id: 'n3', x: 425, y: 30, op: { kind: 'approval', mode: 'manual' } },
        { id: 'n4', x: 425, y: 205, op: { kind: 'tool', tool: 'abs' } },
        { id: 'n5', x: 640, y: 120, op: { kind: 'report' } },
      ],
      edges: [
        { source: 'n1', target: 'n2' }, { source: 'n2', target: 'n3', when: 'yes' },
        { source: 'n2', target: 'n4', when: 'no' }, { source: 'n3', target: 'n5' }, { source: 'n4', target: 'n5' },
      ],
    },
  };
  const ops: Op[] = [
    { kind: 'input' }, { kind: 'tool', tool: 'square' }, { kind: 'validate', cmp: 'lte' },
    { kind: 'approval', mode: 'manual' }, { kind: 'report' },
  ];
  return { name: '计算与复核', visual: {
    concurrency: 2,
    nodes: ops.map((op, i) => ({ id: 'n' + (i + 1), x: i * 204, y: 60, op })),
    edges: ops.slice(1).map((_, i) => ({ source: 'n' + (i + 1), target: 'n' + (i + 2) })),
  } };
}
