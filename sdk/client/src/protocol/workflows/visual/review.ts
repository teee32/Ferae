import { actions, type Log, type Snapshot } from './types.js';

type Preview = NonNullable<Snapshot['progress']['preview']>;
type Condition = NonNullable<Preview['conditions']>[number];
type Input = Preview['inputs'][number];

// Bindings and revision IDs come from the run snapshot. A provider profile,
// artifact head or the live project policies may have changed since review.
export function operationSummary(job: Snapshot, node: string) {
  const binding = job.payload.bindings.find(b => b.node === node);
  if (binding?.kind === 'agent') return [
    '问题 · ' + binding.question,
    '模型修订 ' + job.payload.providers[node] + ' · 最多调用 ' + binding.model_calls + ' 次',
  ];
  if (binding?.kind === 'executor') return [
    '程序 ' + binding.tool + ' · v' + binding.version + ' · ' + binding.environment,
    '输出类型 ' + binding.output_kind,
    ...(binding.approval_id ? ['项目执行批准 ' + binding.approval_id] : []),
  ];
  return [];
}

const arms = { yes: '是', no: '否' };
export function conditionSummary(job: Snapshot, logs: Log[], gate: Condition) {
  const step = job.payload.visual.nodes.find(n => n.id === gate.source);
  const bound = job.payload.bindings.find(b => b.node === gate.source);
  const output = logs.findLast(r => r.pins.node === gate.source && r.status === 'succeeded')?.output;
  const comparison = step?.op.kind === 'condition' && bound?.kind === 'condition' && gate.observed &&
    output?.branch === gate.observed && output.value !== undefined
    ? '判断「' + output.value + ' ' + actions[step.op.cmp] + ' ' + bound.threshold + '」 · ' : '';
  return gate.source + ' · ' + comparison + '要求「' + arms[gate.required] +
    '」 · 实际「' + (gate.observed ? arms[gate.observed] : '未执行') + '」';
}

export function inputSummary(job: Snapshot, { source, output }: Input) {
  const search = job.payload.bindings.find(b => b.node === source);
  if (search?.kind === 'knowledge' && output.references) {
    if (search.selection) {
      const method = { fulltext: '关键词', semantic: '语义', hybrid: '混合' }[search.selection.method];
      return source + ' · ' + method + '检索「' + search.q + '」 · 范围「' + (search.scope ?? '项目全部') +
        '」 · 手动固定 ' + output.references.length + ' 条';
    }
    return source + ' · 检索「' + search.q + '」 · 范围「' + (search.scope ?? '项目全部') +
      '」 · 命中 ' + output.references.length + ' 条';
  }
  const file = output.file_node && job.payload.files[output.file_node];
  const value = file ? file.filename + ' · 资料修订 ' + file.revision_id :
    output.version_id ? '产物版本 ' + output.version_id :
    output.child_id ? '子任务 ' + output.child_id : output.report ?? output.value ?? '请核对输入';
  return source + ' · ' + value;
}
