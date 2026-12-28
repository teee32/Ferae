import { AsyncLocalStorage } from 'node:async_hooks';
import { HttpError } from '../errors.js';
import { assemblyRoute, type AssemblyRoute, processor, NATIVE_PARSER, PROCESSING_ENGINE, PROCESSING_PROTOCOL, type ProcessingModule, type ProcessingSource } from './config.js';
export interface ProcessingPlan { assembly?: AssemblyRoute; protocol: number; engine: string; legacy: string; processors: Record<Exclude<ProcessingModule, 'pdf_text'>, 'legacy' | 'rust'> & {pdf_text?:'legacy'|'rust'} }
export interface ProcessingContext extends ProcessingPlan { attempt: number; sourceFingerprint: string }
const contexts = new AsyncLocalStorage<ProcessingContext>();
export function processingContext(): ProcessingContext | undefined { return contexts.getStore(); }
export function legacyProcessingPlan(): ProcessingPlan {
  return { protocol: PROCESSING_PROTOCOL, engine: PROCESSING_ENGINE, legacy: NATIVE_PARSER, processors: { text: 'legacy', structure: 'legacy', file: 'legacy', epub: 'legacy', pdf_text: 'legacy' } };
}
export function processingPlan(source?: ProcessingSource): ProcessingPlan {
  const file = processor('file');
  const assembly = assemblyRoute(source, file);
  return { protocol: PROCESSING_PROTOCOL, engine: PROCESSING_ENGINE, legacy: NATIVE_PARSER, ...(assembly && { assembly }),
    processors: { text: processor('text'), structure: processor('structure'), file, epub: processor('epub'), pdf_text: processor('pdf_text') } };
}
export function withProcessingContext<T>(attempt: number, sourceFingerprint: string, action: () => Promise<T>, plan: ProcessingPlan = processingPlan()): Promise<T> {
  if (plan.protocol !== PROCESSING_PROTOCOL || plan.engine !== PROCESSING_ENGINE || plan.legacy !== NATIVE_PARSER || !plan.processors || ['text', 'structure', 'file', 'epub'].some(module => !['legacy', 'rust'].includes(plan.processors[module as ProcessingModule]??''))) throw new HttpError(409, 'processing_version_unavailable', '任务固定的处理器版本不可用，请恢复兼容版本或创建新任务');
  if (plan.processors.pdf_text !== undefined && !['legacy','rust'].includes(plan.processors.pdf_text)) throw new HttpError(409, 'processing_version_unavailable', '任务固定的 PDF 文字处理器不可用');
  if (plan.assembly !== undefined && (!['native', 'stream', 'promote'].includes(plan.assembly) ||
      (plan.assembly === 'native') !== (plan.processors.file === 'rust')))
    throw new HttpError(409, 'processing_version_unavailable', '任务固定的装配方式不可用');
  // Protocol-1 plans created before this additive module pinned the old PDF path.
  return contexts.run({ ...plan, processors: { ...plan.processors, pdf_text: plan.processors.pdf_text ?? 'legacy' }, attempt, sourceFingerprint }, action);
}
export function selectedProcessor(module: ProcessingModule): 'legacy' | 'rust' { return contexts.getStore()?.processors[module] ?? processor(module); }
