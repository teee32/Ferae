import { feraeSetting } from '../environment.js';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { uploadChunkBytes } from '../uploads/limits.js';
export const PROCESSING_PROTOCOL = 1;
export type ProcessingSource = { format: string; bytes: number };
export type AssemblyRoute = 'promote' | 'stream' | 'native';

/** Pin the chosen route before durable enqueue. An installed binary alone
 * is not evidence of a speedup. The paired CSV trial did not qualify for
 * automatic native selection. Explicit engine choices always take precedence. */
export function assemblyRoute(source: ProcessingSource | undefined, file: 'legacy' | 'rust'): AssemblyRoute | undefined {
  const mode = feraeSetting('PROCESSING_POLICY') ?? 'configured';
  if (mode !== 'auto' && mode !== 'configured') throw new Error('Invalid FERAE_PROCESSING_POLICY or VIBE_PROCESSING_POLICY');
  if (mode === 'configured' || !source || !Number.isSafeInteger(source.bytes) || source.bytes < 1) return;
  if (file === 'rust') return 'native';
  return source.bytes <= uploadChunkBytes ? 'promote' : 'stream';
}
// Protocol 1 workers and persisted plans compare both identifiers byte-for-byte.
export const NATIVE_PARSER = 'vibe-native-1';
export const PROCESSING_ENGINE = 'vibe-processing-1';
export type ProcessingModule = 'text' | 'structure' | 'file' | 'epub' | 'pdf_text';
export function processor(module: ProcessingModule): 'legacy' | 'rust' {
  const value = feraeSetting(`${module.toUpperCase()}_PROCESSOR`) ?? 'legacy';
  if (value !== 'legacy' && value !== 'rust') throw new Error(`Invalid ${module} processor`);
  return value;
}
export function workerExecutable(): string {
  const override = feraeSetting('PROCESSING_WORKER');
  if (override) return resolve(override);
  const filename = 'ferae-processing-worker' + (process.platform === 'win32' ? '.exe' : '');
  const distributed = fileURLToPath(new URL('../native/' + filename, import.meta.url));
  return existsSync(distributed) ? distributed : resolve('target/release', filename);
}
