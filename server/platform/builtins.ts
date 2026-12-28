import { packages } from '../handoff/domains.js';
import { digest } from '../research/text.js';
import { parseCsv } from '../research/workflows/csv.js';
import { available } from '../research/workflows/definition.js';
import type { Dispatch, Executor } from '../runs/executor.js';
import { denied, evidence, inputIds, inputs, reference, type Input } from './context.js';
import { meanOfColumn, numericCell } from './measurements.js';
import type { AgentReport, AgentRequest, TaskSpec } from './orchestration/types.js';
import { textLimit } from './versions.js';

export interface ToolOption {
  tool: string;
  description: string;
  inputs: string[];
  outputs: string[];
  output_kind: string;
  environment: string;
  version: string;
  installation_id?: string;
  package_id?: string;
  grant_revision?: number;
  stdio?: boolean;
}

// Existing optional fields are part of the Reading API. Keep their meaning
// stable for earlier snapshots even if more tool versions are registered.
export const builtinDefaults = Object.freeze({ environment: 'local', version: '1' });

function local(tool: string, description: string, output_kind = '', inputs: string[] = []): ToolOption {
  return { tool, description, inputs, outputs: output_kind ? [output_kind] : [], output_kind, ...builtinDefaults };
}

export function builtinOptions(executors: readonly Executor[]) {
  const tools = [
    local('library.search', '检索指定版次的项目资料，保留原文定位'),
    local('research.report', '汇编明确共享的结果和版本链接，发布 Markdown 报告', 'markdown'),
    local('writing.revise', '根据选定的 Markdown 基线提交候选全文，等待审阅'),
  ];
  if (available('csv.read')) tools.push(local('csv.stats', '统计 CSV 中每列的数量、范围和均值', 'json', ['csv']));
  for (const pkg of packages) {
    if (trusted(executors, pkg.tool)) tools.push(local(pkg.tool, pkg.handler.description, pkg.output, pkg.inputs));
  }
  return tools;
}

function trusted(executors: readonly Executor[], name: string) {
  return executors.find(e => e.tool === name && e.version === builtinDefaults.version &&
    e.environment === builtinDefaults.environment && !e.binding && !e.resources && !e.evidenceInputs && e.idempotent && e.enabled());
}

export function builtin(executors: readonly Executor[], spec: TaskSpec) {
  if (spec.installation_id || spec.mcp || (spec.environment && spec.environment !== builtinDefaults.environment) ||
      (spec.version && spec.version !== builtinDefaults.version)) throw denied();
  if (spec.kind === 'summary') {
    if (spec.output_kind && spec.output_kind !== 'markdown') throw denied();
    return local('summary', '核对已授权的上游结果', spec.output_kind);
  }
  const tool = builtinOptions(executors).find(t => t.tool === spec.tool);
  if (!tool || (spec.output_kind && spec.output_kind !== tool.output_kind) ||
      (tool.tool === 'library.search' && !spec.document_ids?.length) ||
      (tool.tool === 'writing.revise' && (!spec.edit_version_id || !spec.context))) throw denied();
  return tool;
}

export function statistics(file: Pick<Input, 'bytes'>) {
  const { columns, rows } = parseCsv(file.bytes);
  return JSON.stringify({ rows: rows.length, columns: columns.map((name, index) => {
    const values = rows.map(r => numericCell(r[index])).filter(v => v !== undefined);
    const count = values.length;
    if (!count) return { name, count };
    return { name, count, min: Math.min(...values), max: Math.max(...values), mean: meanOfColumn(values) };
  }) }, null, 2);
}

function report(request: AgentRequest, files: Input[]) {
  // Only the trusted host constructs links. Keep untrusted output in literal
  // indented code blocks, separate from source versions and the user's goal.
  const { goal, context } = request.task;
  const formats = new Map(files.map(({ version }) => [version.id, version.kind]));
  const blocks = request.upstream.map(({ key, result }) => {
    const body = result.text?.replace(/\r\n?/g, '\n').split('\n').map(line => '    ' + line).join('\n');
    // Binary outputs may have no text. Associate the task with its actual
    // file types instead of leaving an empty heading above unrelated links.
    const kinds = new Set<string>();
    for (const id of [result.version_id, ...result.version_ids ?? []]) {
      if (!id) continue;
      const kind = formats.get(id);
      if (!kind) throw denied();
      if (/^[a-z\d][a-z\d.+_-]{0,63}$/i.test(kind)) kinds.add(kind.toUpperCase());
    }
    const heading = ['## ' + key, ...kinds].join(' · ');
    return [heading, body, result.proposal_id && '待审阅提案 ' + result.proposal_id].filter(Boolean).join('\n\n');
  });
  return ['# ' + goal, context, ...blocks, files.length && '## 引用版本',
    ...files.map(({ version }) => '- ' + reference(version) + ' · SHA-256 ' + version.sha256)].filter(Boolean).join('\n\n');
}

async function dispatch(request: AgentRequest, executor: Executor, kind: string, files: Input[]): Promise<AgentReport> {
  const { user_id, project_id, run_id, signal } = request;
  function selected(id: string) {
    const file = files.find(v => v.version.id === id);
    if (!file) throw denied();
    return file;
  }
  // These tools create new artifacts. Existing heads are never overwritten.
  const command: Dispatch = {
    boundaries: [], authorize: request.assertActive,
    user_id, project_id, run_id, signal, external_id: null,
    input: { kind, project_id, tool: executor.tool, version: executor.version, environment: executor.environment,
      input_version_ids: inputIds(request), artifact_id: null, expected_version_id: null },
    async describe(id) { return selected(id).version; },
    async *read(id) { yield selected(id).bytes; },
  };
  await request.assertActive();
  const outcome = await executor.submit(command);
  if (outcome.status !== 'succeeded') return { status: 'failed', error_code: 'executor_failed', usage: { tool_calls: 1 } };
  const chunks = [];
  let size = 0;
  for await (const bytes of outcome.bytes) {
    signal.throwIfAborted();
    if ((size += bytes.length) > textLimit) throw denied();
    chunks.push(bytes);
  }
  const output = Buffer.concat(chunks);
  if (outcome.content.byte_size !== size || digest(output) !== outcome.content.sha256) throw denied();
  return { status: 'succeeded', result: {}, output, usage: { tool_calls: outcome.tool_calls ?? 1 } };
}

export async function runBuiltin(executors: readonly Executor[], request: AgentRequest): Promise<AgentReport> {
  const { tool, inputs: kinds, output_kind } = builtin(executors, request.task);
  await request.progress('running_tool');
  const files = await inputs(request, 3 * textLimit);
  if (kinds.length && (files.length !== kinds.length || kinds.some((k, i) => k !== files[i].version.kind))) throw denied();
  const usage = { tool_calls: 1 };
  if (tool === 'writing.revise') return { status: 'succeeded', result: {}, output: Buffer.from(request.task.context!), usage };
  if (tool === 'library.search') return { status: 'succeeded', result: { text: JSON.stringify(await evidence(request)) }, usage };
  if (tool === 'csv.stats' || tool === 'summary' || tool === 'research.report') {
    const text = tool === 'csv.stats' ? statistics(files[0]) : report(request, files);
    if (Buffer.byteLength(text) > textLimit) throw denied();
    return { status: 'succeeded', result: { text: Array.from(text).slice(0, 32_768).join('') },
      ...(output_kind && { output: Buffer.from(text) }), usage };
  }
  const executor = trusted(executors, tool);
  if (!executor) throw denied();
  return dispatch(request, executor, output_kind, files);
}
