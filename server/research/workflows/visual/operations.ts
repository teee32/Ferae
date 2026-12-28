import { HttpError } from '../../../errors.js';
import { readTaskKnowledge } from '../../../knowledge/references.js';
import { searchKnowledge } from '../../../knowledge/service.js';
import type { Executor } from '../../../runs/executor.js';
import { submitRun } from '../../../runs/store.js';
import type { User } from '../../../types.js';
import { enqueueJob } from '../../enqueue.js';
import { canonicalJson, digest } from '../../text.js';
import { readCsv } from '../csv.js';
import { requireTool, specFor } from '../definition.js';
import { agentBackground, invalid, layers, type Aggregate, type Binding, type Graph, type Node } from './definition.js';
import { executorTarget } from './permission.js';
import { handoffVersion, type VisualJob } from './store.js';

// Outputs are small JSON values or references. No knowledge prose, model
// output, credentials or untrusted file content can become an operation.
export interface Output {
  skipped?: boolean;
  value?: number;
  branch?: 'yes' | 'no';
  iterations?: number[];
  file_node?: string;
  version_id?: string;
  child_id?: string;
  report?: string;
  versions?: string[];
  references?: { entry_id: string; version: number; content_hash: string }[];
}

export function number(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e100) {
    throw new HttpError(422, 'invalid_number', '运算超出数值范围，请核对输入参数');
  }
  return value;
}

export function aggregate(tool: Aggregate, values: number[]) {
  if (!values.length) throw invalid('没有可合并的数值');
  if (tool === 'min') return Math.min(...values);
  if (tool === 'max') return Math.max(...values);
  if (tool === 'product') return values.reduce((a, b) => number(a * b), 1);
  const sum = values.reduce((a, b) => number(a + b), 0);
  return number(tool === 'mean' ? sum / values.length : sum);
}

export function compute(op: Node['op'], values: number[], binding?: Binding): Output {
  const value = number(values[0]);
  if (op.kind === 'join') return { value: aggregate(op.tool, values) };
  if (op.kind === 'tool') {
    const result = op.tool === 'square' ? value * value : Math[op.tool](value);
    return { value: number(result) };
  }
  if (op.kind === 'loop' && binding?.kind === 'loop') {
    const iterations = [];
    let current = value;
    for (let i = 0; i < op.count; i++) {
      current = number(op.tool === 'add' ? current + binding.operand : current * binding.operand);
      iterations.push(current);
    }
    return { value: current, iterations };
  }
  if ((op.kind === 'condition' || op.kind === 'validate') && binding?.kind === op.kind) {
    const bound = binding.threshold;
    const ok = op.cmp === 'lte' ? value <= bound : op.cmp === 'gte' ? value >= bound : value === bound;
    if (op.kind === 'condition') return { value, branch: ok ? 'yes' : 'no' };
    if (!ok) throw new HttpError(422, 'validation_failed', '数值未通过本步骤校验，请修正参数后局部重跑');
    return { value };
  }
  throw invalid('数值步骤缺少运行参数');
}

export function subflow(plan: Graph, value: number): Output {
  const values = new Map<string, number>();
  let result = value;
  for (const { id, op } of layers(plan).flat()) {
    const inputs = plan.edges.filter(e => e.target === id).map(e => values.get(e.source)!);
    result = op.kind === 'input' ? value : number(compute(op, inputs).value);
    values.set(id, result);
  }
  return { value: result };
}

export type Inputs = { source: string; output: Output }[];

function report(inputs: Inputs): Output {
  const lines = inputs.map(({ source, output: o }) => {
    const text = o.version_id ? '项目版本 ' + o.version_id : o.value !== undefined ? String(o.value)
      : o.child_id ? '研究任务 ' + o.child_id : o.file_node ? '所选资料 ' + o.file_node : '见上游报告';
    return '| ' + source + ' | ' + text + ' |';
  });
  return {
    report: ['# 工作流结果', '', '| 步骤 | 结果 |', '| --- | --- |', ...lines, ''].join('\n'),
    versions: [...new Set(inputs.flatMap(i => i.output.version_id ? [i.output.version_id] : i.output.versions ?? []))],
  };
}

export async function perform(
  user: User, job: VisualJob, node: Node, binding: Binding | undefined, inputs: Inputs,
  executors: readonly Executor[], signal: AbortSignal, policy?: string, operation?: string,
): Promise<Output> {
  const { id, op } = node;
  const project = job.project_id;
  const key = 'workflow:' + job.id + ':' + id;
  const review = operation ? { node: id, operation } : undefined;
  const first = inputs[0]?.output;
  switch (op.kind) {
    case 'input':
      if (binding?.kind === 'input') return { value: binding.value };
      break;
    case 'file':
      return { file_node: id };
    case 'version':
      if (binding?.kind === 'version') return { version_id: binding.version_id };
      break;
    case 'handoff':
      if (binding?.kind === 'handoff') return {
        version_id: binding.run_id ? await handoffVersion(user, project, binding.run_id) : binding.version_id,
      };
      break;
    case 'knowledge': {
      if (binding?.kind !== 'knowledge') break;
      // A user-selected result can originate from a semantic search. The
      // provider call belongs to that explicit selection, never a background
      // step or a retry. Re-check the exact scope and approved versions.
      const records = binding.selection
        ? await readTaskKnowledge(user, project, binding.selection.pins, binding.scope)
        : (await searchKnowledge(user, project, { q: binding.q, scope: binding.scope, limit: op.limit })).items;
      return { value: records.length,
        references: records.map(({ entry_id, version, content_hash }) => ({ entry_id, version, content_hash })) };
    }
    case 'csv': {
      if (binding?.kind !== 'csv' || !first.file_node) break;
      requireTool(specFor({ tool: 'csv.read', version: 1 }));
      const table = await readCsv(job.payload.files[first.file_node], signal);
      const col = table.columns.indexOf(binding.column);
      if (col < 0) throw new HttpError(422, 'missing_column', '找不到所选列，请核对 CSV 表头');
      return { value: aggregate(op.tool, table.rows.map(row => number(row[col].trim() ? Number(row[col]) : undefined))) };
    }
    case 'tool': case 'join': case 'loop': case 'condition': case 'validate':
      return compute(op, inputs.map(i => number(i.output.value)), binding);
    case 'approval': case 'publish':
      return first;
    case 'report':
      return report(inputs);
    case 'subflow':
      return subflow(job.payload.subflows[id].visual, number(first.value));
    case 'executor': {
      if (binding?.kind !== 'executor') break;
      const result = await submitRun(user, {
        ...executorTarget(project, binding, inputs), approval_id: binding.approval_id,
      }, key, executors, {
        externalClientId: job.payload.external_client_id,
        parent: { id: job.id, lease_owner: job.lease_owner, policy, review },
      });
      return { child_id: result.id };
    }
    case 'agent': {
      const background = agentBackground(job.payload.visual, id);
      const fileNode = inputs.find(i => i.source !== background?.source)?.output.file_node;
      if (binding?.kind !== 'agent' || !fileNode || inputs.length !== (background ? 2 : 1)) break;
      const file = job.payload.files[fileNode];
      const refs = background && inputs.find(i => i.source === background.source)?.output.references;
      if (!file || (background && (!refs || refs.length > background.limit))) break;
      const child = await enqueueJob(user, {
        kind: 'research_task', project_id: project, document_id: file.document_id, revision_id: file.revision_id,
        provider_id: binding.provider_id, idempotency_key: key,
        payload: {
          question: binding.question, plugins: [], budget: { model_calls: binding.model_calls },
          ...(refs?.length ? { knowledge: refs.map(({ entry_id, version, content_hash }) =>
            ({ entry_id, version, content_hash })) } : {}),
        },
      }, { id: job.id, lease_owner: job.lease_owner, policy, review, providerRevision: job.payload.providers[id] });
      return { child_id: child.id };
    }
  }
  throw invalid('节点与实际输入不匹配');
}

export const hash = (value: unknown) => digest(canonicalJson(value));
