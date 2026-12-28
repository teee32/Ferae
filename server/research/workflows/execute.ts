import type { Executor } from '../../runs/executor.js';
import { db } from '../../db.js';
import { HttpError } from '../../errors.js';
import type { User } from '../../types.js';
import { coreTool } from '../task-input.js';
import { TaskLedger } from '../task-ledger.js';
import { CoreProvider, ToolGateway } from '../tool-gateway.js';
import type { ResearchJob, WorkerContext } from '../types.js';
import { canonicalJson, digest } from '../text.js';
import { requireTool, specFor, validate, type Definition, type Parameters } from './definition.js';
import { plot, readCsv, selectColumns, type Table } from './csv.js';
import type { FilePin } from './files.js';

export interface WorkflowPayload extends Definition {
  template_id: string | null;
  version: number | null;
  parameters: Parameters;
  files: Record<string, FilePin>;
}

async function checkIndex(pin: FilePin) {
  if (!(await db.query('SELECT 1 FROM document_indexes WHERE revision_id=$1 AND fingerprint=$2',
    [pin.revision_id, pin.index])).rowCount) throw new HttpError(409, 'source_index_changed', '原文索引已变化，请重新运行');
}

export const workflowSettled = Symbol('workflow settled');

export async function runWorkflow(user: User, job: ResearchJob, context: WorkerContext, executors: readonly Executor[] = []) {
  if (job.payload.visual) {
    const { runDiagram } = await import('./visual/engine.js');
    return runDiagram(user, job, context, executors);
  }
  const plan = job.payload as unknown as WorkflowPayload;
  validate(plan.steps, undefined, plan.parameters);
  const ledger = new TaskLedger(job, { model_calls: 0, input_tokens: 0, output_tokens: 0,
    tool_calls: 64, wall_seconds: 300, egress_bytes: 0 });
  const tables = new Map<string, Table>();
  const artifacts = [];
  for (const [i, step] of plan.steps.entries()) {
    const seq = i + 1;
    const spec = specFor(step);
    const file = plan.files[step.id];
    const input = Object.fromEntries(Object.entries(step.inputs).map(([key, binding]) => [key,
      'fixed' in binding ? binding.fixed : 'parameter' in binding ? plan.parameters[binding.parameter] : binding]));
    await context.checkpoint({ stage: step.description, completed: i, total: plan.steps.length, seq });
    try {
      const output = await ToolGateway.callRegistered(ledger, context, {
        tool: spec.tool, input, pins: { step: step.id, version: spec.version, file },
        evidence: spec.output === 'blocks' ? 'source' : 'none',
      }, async signal => {
        requireTool(spec);
        if (spec.tool === 'library.search') {
          await checkIndex(file);
          const provider = new CoreProvider(user, { ...job, document_id: file.document_id, revision_id: file.revision_id });
          const result = await provider.call(coreTool('library.search', spec.title, { query: 1000 }), { query: String(input.query) }, signal);
          await checkIndex(file);
          return { kind: 'blocks' as const, ...result };
        }
        const table = file ? await readCsv(file, signal) : tables.get(((input.table ?? input.data) as { from: string }).from);
        if (!table) throw new HttpError(409, 'missing_input', '未找到上游表格');
        switch (spec.tool) {
          case 'csv.read': return table;
          case 'csv.select': return selectColumns(table, String(input.x), String(input.y));
          case 'chart.plot': return plot(table, String(input.style), Number(input.limit));
          default: throw new HttpError(409, 'tool_unavailable', '工具未注册');
        }
      });
      if (output.kind === 'table') tables.set(step.id, output);
      artifacts.push({ step: step.id, seq, kind: output.kind, hash: digest(canonicalJson(output)) });
    } catch (error) {
      if (error instanceof HttpError) throw new HttpError(error.statusCode, error.code,
        '第 ' + seq + ' 步「' + step.description + '」：' + error.message);
      throw error;
    }
  }
  return { artifacts };
}
