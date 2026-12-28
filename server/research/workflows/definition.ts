import { feraeSetting } from '../../environment.js';
import { z } from 'zod';
import { packageEnabled } from '../../handoff/availability.js';
import { HttpError } from '../../errors.js';
import { validTaskJson } from '../task-json.js';

const text = z.string().trim().min(1).max(1000);
export const file = z.strictObject({ document_id: z.uuid(), revision_id: z.uuid() });
export const value = z.union([file, text, z.number()]);
const stepId = z.string().regex(/^s[1-9][0-9]{0,4}$/);
const binding = z.union([
  z.strictObject({ fixed: value }),
  z.strictObject({ parameter: z.string().regex(/^s[1-9][0-9]{0,4}_[a-z_]{1,32}$/) }),
  z.strictObject({ from: stepId }),
]);
export const step = z.strictObject({
  id: stepId, tool: z.string().min(1).max(80), version: z.int().positive(),
  description: text.max(240), inputs: z.record(z.string(), binding),
});
export const definition = z.strictObject({ name: text.max(100), steps: z.array(step).min(1).max(12) });
export const create = definition.extend({ source_job_id: z.uuid() });
// Versions are stored as PostgreSQL integer values. Reject out-of-range
// selectors at the boundary before an SQL integer cast can fail.
export const templateVersion = z.int().positive().max(2147483647);
export const update = definition.extend({ version: templateVersion });
export const copy = z.strictObject({ target_project_id: z.uuid(), version: templateVersion });
export const run = z.union([
  z.strictObject({ template_id: z.uuid(), version: templateVersion, parameters: z.record(z.string(), value) }),
  z.strictObject({ file, x: text, y: text, style: z.enum(['line', 'bar']), limit: z.int().min(1).max(2000) }),
]);

export type FileRef = z.infer<typeof file>;
export type Value = z.infer<typeof value>;
export type Step = z.infer<typeof step>;
export type Definition = z.infer<typeof definition>;
export type Template = Definition & { id: string; project_id: string; version: number; source_job_id: string | null };
export type Parameters = Record<string, Value>;
export interface Field {
  type: 'file' | 'text' | 'number' | 'option';
  label: string;
  accepts?: 'table' | 'pair';
  options?: string[];
  min?: number;
  max?: number;
}
export interface Spec {
  tool: string;
  version: number;
  title: string;
  fields: Record<string, Field>;
  output: 'table' | 'pair' | 'chart' | 'blocks';
}

// Only reviewed, deterministic operations are eligible. A tool name from a
// model, a plugin installation or a client never registers a new operation.
export const catalog: Spec[] = [
  { tool: 'csv.read', version: 1, title: '读取 CSV', output: 'table',
    fields: { file: { type: 'file', label: '输入 CSV' } } },
  { tool: 'csv.select', version: 1, title: '选择两列', output: 'pair', fields: {
    table: { type: 'file', accepts: 'table', label: '原始表格 CSV' },
    x: { type: 'text', label: '横轴列名' }, y: { type: 'text', label: '纵轴列名' },
  } },
  { tool: 'chart.plot', version: 1, title: '生成图表', output: 'chart', fields: {
    data: { type: 'file', accepts: 'pair', label: '两列数据 CSV' },
    style: { type: 'option', label: '图表类型', options: ['line', 'bar'] },
    limit: { type: 'number', label: '最多绘制行数', min: 1, max: 2000 },
  } },
  { tool: 'library.search', version: 1, title: '检索原文', output: 'blocks', fields: {
    file: { type: 'file', label: '项目资料' }, query: { type: 'text', label: '检索词' },
  } },
];

export function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success || !validTaskJson(input)) throw new HttpError(400, 'invalid_workflow', '请检查步骤、必填参数、文件版本和字段类型');
  return parsed.data;
}

export function available(tool: string) {
  if (tool === 'chart.plot' && !packageEnabled('csv-charts')) return false;
  return !feraeSetting('DISABLED_WORKFLOW_TOOLS')?.split(',').map(t => t.trim()).includes(tool);
}

export function specFor(step: Pick<Step, 'tool' | 'version'>): Spec {
  const spec = catalog.find(item => item.tool === step.tool && item.version === step.version);
  if (!spec) throw new HttpError(409, 'tool_unavailable', '缺少工具或版本不匹配：' + step.tool);
  return spec;
}

export function requireTool(spec: Spec) {
  if (!available(spec.tool)) throw new HttpError(409, 'tool_unavailable', '缺少工具：' + spec.title + '（' + spec.tool + '），请联系管理员启用');
}

export function csvPlan(input: Extract<z.infer<typeof run>, { file: FileRef }>): Definition {
  const make = (id: string, tool: string, inputs: Step['inputs']) => ({
    id, tool, version: 1, description: specFor({ tool, version: 1 }).title, inputs,
  });
  return { name: 'CSV 制图', steps: [
    make('s1', 'csv.read', { file: { fixed: input.file } }),
    make('s2', 'csv.select', { table: { from: 's1' }, x: { fixed: input.x }, y: { fixed: input.y } }),
    make('s3', 'chart.plot', { data: { from: 's2' }, style: { fixed: input.style }, limit: { fixed: input.limit } }),
  ] };
}

function checkValue(field: Field, actual: Value | undefined): asserts actual is Value {
  const ok = field.type === 'file' ? file.safeParse(actual).success
    : field.type === 'text' ? text.safeParse(actual).success
    : field.type === 'number' ? typeof actual === 'number' && Number.isInteger(actual) && actual >= field.min! && actual <= field.max!
    : typeof actual === 'string' && field.options!.includes(actual);
  if (!ok) throw new HttpError(400, 'invalid_parameter', '请检查参数：' + field.label);
}

// Source identities are stable across selections. Never infer an edge by
// comparing values, or silently fall back to an old job's artifact.
export function validate(steps: Step[], source?: Step[], parameters?: Parameters) {
  const outputs = new Map<string, string>();
  const keys = new Set<string>();
  let last = -1;
  for (const step of steps) {
    const spec = specFor(step);
    const index = source?.findIndex(s => s.id === step.id) ?? last + 1;
    const original = source?.[index];
    if (index <= last || outputs.has(step.id) || (original && (step.tool !== original.tool || step.version !== original.version))) {
      throw new HttpError(400, 'step_mismatch', '只能按原顺序选择已成功的步骤');
    }
    last = index;
    if (Object.keys(step.inputs).some(k => !Object.hasOwn(spec.fields, k))) throw new HttpError(400, 'unknown_input', '存在未声明的输入');
    for (const [key, field] of Object.entries(spec.fields)) {
      const input = step.inputs[key];
      const prior = original?.inputs[key];
      const from = prior && 'from' in prior ? prior.from : undefined;
      if (!input || ('from' in input
        ? !field.accepts || outputs.get(input.from) !== field.accepts || (source && input.from !== from)
        : from && (outputs.has(from) || !('parameter' in input)))) {
        throw new HttpError(400, 'missing_input', step.description + ' 缺少' + field.label + '，请勾选上游步骤或设为运行时文件');
      }
      if ('fixed' in input) checkValue(field, input.fixed);
      if ('parameter' in input) {
        if (input.parameter !== step.id + '_' + key) throw new HttpError(400, 'invalid_parameter', '参数标识与步骤不匹配');
        keys.add(input.parameter);
        if (parameters) checkValue(field, parameters[input.parameter]);
      }
    }
    outputs.set(step.id, spec.output);
  }
  if (parameters && Object.keys(parameters).some(k => !keys.has(k))) throw new HttpError(400, 'unknown_parameter', '请移除模板未声明的参数');
}

export function filesOf(steps: Step[], parameters: Parameters = {}) {
  const files: { step: Step; file: FileRef }[] = [];
  for (const step of steps) {
    for (const input of Object.values(step.inputs)) {
      const v = 'fixed' in input ? input.fixed : 'parameter' in input ? parameters[input.parameter] : undefined;
      if (v && typeof v === 'object') files.push({ step, file: v });
    }
  }
  return files;
}

// Project files and free text (including search queries and column names)
// are rebound even if fixed. Only bounded numbers and enums travel as literals.
export function portable(steps: Step[]) {
  return steps.map(step => {
    const spec = specFor(step);
    const inputs: Step['inputs'] = {};
    for (const [key, field] of Object.entries(spec.fields)) {
      const input = step.inputs[key];
      inputs[key] = 'from' in input || field.type === 'number' || field.type === 'option'
        ? input : { parameter: step.id + '_' + key };
    }
    return { id: step.id, tool: spec.tool, version: spec.version, description: step.description, inputs };
  });
}
