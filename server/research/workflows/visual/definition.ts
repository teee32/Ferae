import { z } from 'zod';
import { HttpError } from '../../../errors.js';
import { knowledgePins } from '../../../knowledge/contracts.js';
import { templateVersion } from '../definition.js';

// The anchor identifies an immutable revision, even if it is edited or deleted
// while paging. PostgreSQL compares timestamps at full precision.
export const pageCursor = z.string().regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.[1-9][0-9]{0,9}$/);
export const listingQuery = z.object({
  before: pageCursor.refine(value => templateVersion.safeParse(Number(value.split('.')[1])).success).optional(),
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.int().min(1).max(100)).optional(),
});

const nodeId = z.string().regex(/^n[1-9][0-9]{0,3}$/);
const coordinate = z.number().min(-50000).max(50000);
const numeric = z.number().min(-1e100).max(1e100);
const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,99}$/);
// Human notes stay local. The portable graph is a whitelist with no free
// text, file IDs, model selection, credentials, approval grants or paths.
const note = z.string().trim().min(1).max(1200).refine(value =>
  !/(?:\p{Cc}|[\\/]|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-|\b(?:bearer|password|api[_ -]?key|authorization|token|secret|private[_ -]?key)\b|sk-[a-z0-9_-]{8,}|[a-z0-9_+=.-]{40,})/iu.test(value));
const title = note.refine(name => name.length <= 80);
const cmp = z.enum(['lte', 'gte', 'eq']);
const aggregate = z.enum(['sum', 'mean', 'min', 'max', 'product']);
const op = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('input') }),
  z.strictObject({ kind: z.literal('file') }),
  z.strictObject({ kind: z.literal('version') }),
  z.strictObject({ kind: z.literal('knowledge'), limit: z.int().min(1).max(20) }),
  z.strictObject({ kind: z.literal('csv'), tool: aggregate }),
  z.strictObject({ kind: z.literal('tool'), tool: z.enum(['abs', 'square', 'sqrt', 'round']) }),
  z.strictObject({ kind: z.literal('loop'), tool: z.enum(['add', 'multiply']), count: z.int().min(1).max(32) }),
  z.strictObject({ kind: z.literal('join'), tool: aggregate }),
  z.strictObject({ kind: z.literal('condition'), cmp }),
  z.strictObject({ kind: z.literal('validate'), cmp }),
  z.strictObject({ kind: z.literal('approval'), mode: z.enum(['manual', 'authorized']) }),
  z.strictObject({ kind: z.literal('report') }),
  z.strictObject({ kind: z.literal('publish') }),
  z.strictObject({ kind: z.literal('agent') }),
  z.strictObject({ kind: z.literal('executor') }),
  // The platform owns scheduling. Consume an explicit group output version
  // or a completed project run through this result port.
  z.strictObject({ kind: z.literal('handoff'), source: z.enum(['external', 'group']) }),
  z.strictObject({ kind: z.literal('subflow') }),
]);
const node = z.strictObject({ id: nodeId, x: coordinate, y: coordinate, op,
  retries: z.int().min(0).max(2).optional() });
const edge = z.strictObject({ source: nodeId, target: nodeId, when: z.enum(['yes', 'no']).optional() });
export const graph = z.strictObject({
  nodes: z.array(node).min(1).max(32), edges: z.array(edge).max(96), concurrency: z.int().min(1).max(4),
});
export const createDiagram = z.strictObject({ name: title, visual: graph });
export const reviseDiagram = createDiagram.extend({ version: templateVersion });
export const diagram = reviseDiagram.extend({ id: z.uuid(), project_id: z.uuid() });

const delegatedParameters = [
  z.strictObject({ node: nodeId, kind: z.literal('input'), value: numeric }),
  z.strictObject({ node: nodeId, kind: z.literal('version'), version_id: z.uuid().toLowerCase() }),
  z.strictObject({ node: nodeId, kind: z.literal('loop'), operand: numeric }),
  z.strictObject({ node: nodeId, kind: z.literal('validate'), threshold: numeric }),
  z.strictObject({ node: nodeId, kind: z.literal('condition'), threshold: numeric }),
  z.strictObject({ node: nodeId, kind: z.literal('approval'), automatic: z.boolean() }),
  z.strictObject({ node: nodeId, kind: z.literal('executor'), tool: identifier, version: identifier,
    environment: identifier, output_kind: identifier, approval_id: z.uuid().toLowerCase().optional() }),
] as const;
const binding = z.discriminatedUnion('kind', [
  ...delegatedParameters,
  z.strictObject({ node: nodeId, kind: z.literal('file'), document_id: z.uuid(), revision_id: z.uuid() }),
  z.strictObject({ node: nodeId, kind: z.literal('knowledge'), q: z.string().trim().min(1).max(1000),
    scope: z.string().trim().min(1).max(80).optional(),
    selection: z.strictObject({ method: z.enum(['fulltext', 'semantic', 'hybrid']), pins: knowledgePins }).optional() }),
  z.strictObject({ node: nodeId, kind: z.literal('csv'), column: z.string().trim().min(1).max(200) }),
  z.strictObject({ node: nodeId, kind: z.literal('agent'), question: z.string().trim().min(1).max(4000),
    provider_id: z.uuid(), model_calls: z.int().min(1).max(6) }),
  z.strictObject({ node: nodeId, kind: z.literal('handoff'), run_id: z.uuid().optional(), version_id: z.uuid().optional() }),
  z.strictObject({ node: nodeId, kind: z.literal('subflow'), template_id: z.uuid(), version: templateVersion }),
]);
export const launch = z.strictObject({
  template_id: z.uuid().toLowerCase(), version: templateVersion, bindings: z.array(binding).max(32),
  restart: z.strictObject({ job_id: z.uuid(), node: nodeId }).optional(),
});
// No personal document, model, subworkflow, approval bypass or arbitrary
// prior job can be referenced by a bearer client. Share the field validators
// with the interactive API so units, version numbers and bounds cannot drift.
const delegatedBindings = delegatedParameters.map(option => option.shape.kind.value);
export const delegatedKinds = new Set([...delegatedBindings,'tool','join','report']);
export const delegatedLaunch = launch.pick({template_id:true,version:true}).extend({
  bindings: z.array(z.discriminatedUnion('kind', delegatedParameters)).max(32),
});
export const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('pause') }),
  z.strictObject({ action: z.literal('resume') }),
  z.strictObject({ action: z.literal('request_approval'), node: nodeId, operation_hash: z.string().regex(/^[0-9a-f]{64}$/) }),
  z.strictObject({ action: z.literal('approve'), node: nodeId, operation_hash: z.string().regex(/^[0-9a-f]{64}$/),
    approval_id: z.uuid().toLowerCase().optional() }),
]);
export const propose = z.strictObject({ title, method: note, source_job_id: z.uuid().optional() });
export const change = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('edit'), version: templateVersion, title, method: note }),
  z.strictObject({ action: z.literal('adopt'), version: templateVersion }),
  z.strictObject({ action: z.literal('delete'), version: templateVersion }),
]);
export const convert = z.strictObject({ version: templateVersion, target_project_id: z.uuid(), name: title });
export const memory = z.strictObject({
  id: z.uuid(), version: templateVersion, project_id: z.uuid(), title: z.string(), method: z.string(),
  state: z.enum(['proposed', 'adopted', 'deleted']), visual: graph.nullable(),
});
export type Diagram = z.infer<typeof diagram>;
export type Graph = z.infer<typeof graph>;
export type Node = Graph['nodes'][number];
export type Binding = z.infer<typeof binding>;
export type Launch = z.infer<typeof launch>;

/** The visual graph and delegation are added by the server, never accepted
 * as client-supplied fields on a launch request. */
export interface LaunchedDiagram extends Launch {
  visual: Graph;
  external_client_id?: string;
}
export type Command = z.infer<typeof command>;
export type Memory = z.infer<typeof memory>;
export type Kind = Node['op']['kind'];
export type Aggregate = z.infer<typeof aggregate>;

export const invalid = (message: string) => new HttpError(400, 'invalid_diagram', message);
export const effects = new Set<Kind>(['agent', 'executor', 'publish']);
const sources = new Set<Kind>(['input', 'file', 'version', 'knowledge', 'handoff']);
const outputs: Partial<Record<Kind, string>> = {
  file: 'file', version: 'version', executor: 'version', handoff: 'version', report: 'report',
  agent: 'agent', publish: 'published',
};
const expects: Partial<Record<Kind, string>> = { csv: 'file', agent: 'file', executor: 'version', publish: 'report' };

// A branch wired directly to an effect controls whether to run it. Its
// numeric value is never a file, an environment, or a grant. Other targets
// continue receiving the numeric branch value as before.
export function isGate(kind: Kind, edge: Graph['edges'][number]) {
  return !!edge.when && effects.has(kind);
}

// Only an explicit search -> agent edge opts in to sharing knowledge.
// Counts passed through approvals, numeric tools or gates remain numbers.
export function agentBackground(plan: Graph, id: string) {
  let background: { source: string; limit: number } | undefined;
  for (const edge of plan.edges) {
    if (edge.target !== id || edge.when) continue;
    const op = plan.nodes.find(n => n.id === edge.source)?.op;
    if (op?.kind !== 'knowledge') continue;
    if (background) throw invalid(id + ' 最多直接连接一个知识检索节点');
    if (op.limit > 4) throw invalid(edge.source + ' 作为研究背景时，最多检索 4 条知识');
    background = { source: edge.source, limit: op.limit };
  }
  return background;
}

// Stable topological order is also the task ledger sequence. Validate the
// whole graph before admitting a run, including branches that might skip.
export function layers(plan: Graph): Node[][] {
  const remaining = new Map(plan.nodes.map(n => [n.id, n]));
  if (remaining.size !== plan.nodes.length) throw invalid('节点编号重复');
  if (plan.nodes.filter(n => n.op.kind === 'publish').length > 1) throw invalid('一次运行最多发布一份报告');
  if (plan.nodes.some(n => n.op.kind === 'publish') &&
    plan.nodes.some(n => n.op.kind !== 'publish' && !plan.edges.some(e => e.source === n.id))) {
    throw invalid('发布报告时，每条分支必须连接到最终报告');
  }
  const seen = new Set<string>();
  for (const edge of plan.edges) {
    const source = remaining.get(edge.source);
    const key = edge.source + ':' + edge.target;
    if (!source || !remaining.has(edge.target) || seen.has(key) || edge.source === edge.target) {
      throw invalid('请检查连接线的两端及重复连接');
    }
    if ((source.op.kind === 'condition') !== !!edge.when) throw invalid('仅条件分支需要选择是或否');
    seen.add(key);
  }
  const result: Node[][] = [];
  const types = new Map<string, string>();
  while (remaining.size) {
    const ready = [...remaining.values()].filter(n =>
      plan.edges.every(e => e.target !== n.id || !remaining.has(e.source)));
    if (!ready.length) throw invalid('不能连接成环，请使用有次数上限的循环节点');
    for (const n of ready) {
      const kind = n.op.kind;
      const background = kind === 'agent' ? agentBackground(plan, n.id) : undefined;
      const input = plan.edges.filter(e => e.target === n.id && !isGate(kind, e) && e.source !== background?.source)
        .map(e => types.get(e.source)!);
      const many = ['join', 'report', 'executor'].includes(kind);
      if (sources.has(kind) ? input.length : !input.length || (!many && input.length !== 1)) {
        throw invalid(n.id + ' 输入数量不正确，请检查连线');
      }
      if (!['approval', 'report'].includes(kind) && input.some(type => type !== (expects[kind] ?? 'number'))) {
        throw invalid(n.id + ' 上游输出类型不匹配');
      }
      if (kind === 'publish' && plan.edges.some(e => e.source === n.id)) throw invalid('发布应当是最后一步');
      if (effects.has(kind) && n.retries) throw invalid('产生副作用的节点不能自动重试');
      types.set(n.id, kind === 'approval' ? input[0] : outputs[kind] ?? 'number');
      remaining.delete(n.id);
    }
    result.push(ready);
  }
  return result;
}

export function bindingsFor(plan: Graph, values: Binding[]) {
  const bindings = new Map(values.map(v => [v.node, v]));
  if (bindings.size !== values.length) throw invalid('输入参数重复');
  for (const { id, op } of plan.nodes) {
    const value = bindings.get(id);
    if (!['report', 'tool', 'join', 'publish'].includes(op.kind) && value?.kind !== op.kind) {
      throw invalid(id + ' 需要本次运行的输入');
    }
    if (op.kind === 'knowledge' && value?.kind === 'knowledge' && (value.selection?.pins.length ?? 0) > op.limit) {
      throw invalid(id + ' 已选知识条数超过节点上限');
    }
    if (op.kind === 'handoff' && value?.kind === 'handoff' &&
      (op.source === 'group' ? !value.version_id || value.run_id : !value.run_id || value.version_id)) {
      throw invalid('协作组需要已交付的产物版本，外部执行需要已完成的运行');
    }
    if (op.kind === 'approval' && op.mode === 'manual' && value?.kind === 'approval' && value.automatic) {
      throw invalid('人工审批不能由运行参数跳过');
    }
  }
  if (values.some(v => !plan.nodes.some(n => n.id === v.node && n.op.kind === v.kind))) {
    throw invalid('参数与节点类型不匹配');
  }
  return bindings;
}

export function downstream(plan: Graph, id: string): Set<string> {
  const affected = new Set([id]);
  if (!plan.nodes.some(n => n.id === id)) throw invalid('找不到重跑起点');
  for (const n of layers(plan).flat()) {
    if (plan.edges.some(e => e.target === n.id && affected.has(e.source))) affected.add(n.id);
  }
  return affected;
}

export function portableGraph(plan: Graph): Graph {
  // New runs ask again for each parameter. Never transfer automatic approval.
  return { ...plan, nodes: plan.nodes.map(n => n.op.kind === 'approval'
    ? { ...n, op: { kind: 'approval', mode: 'manual' } } : n) };
}
