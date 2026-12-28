import { isDeepStrictEqual } from 'node:util';
import { processingWorker } from './client.js';
import { HttpError } from '../errors.js';
export interface AssemblyInput {
  chunks: { path: string; bytes: number; sha256: string }[];
  output: string;
  bytes: number;
  sha256: string;
  verified_chunk_v1?: { dev: string; ino: string; mtime_ns: string; ctime_ns: string };
}
export async function assembleUpload(input: AssemblyInput, signal?: AbortSignal) {
  let result: unknown[];
  try { result = await processingWorker().run('assemble', Buffer.from(JSON.stringify(input)), signal); }
  catch (error) {
    if (error instanceof HttpError) {
      const codes: Record<string, [string, string]> = {
        source_integrity: ['UPLOAD_HASH_MISMATCH', '完整文件校验失败，请重新选择原文件上传'],
        chunk_integrity: ['CHUNK_HASH_MISMATCH', '保存的分块校验失败，请重新上传'],
        size_mismatch: ['UPLOAD_SIZE_MISMATCH', '保存的分块大小不符'],
      };
      const mapped = codes[error.code];
      if (mapped) throw new HttpError(422, mapped[0], mapped[1]);
    }
    throw error;
  }
  return checkedAssembly(input, result);
}

/** A v1 worker unaware of this extension writes the ordinary output file.
 * Only an exact acknowledgement permits promotion of the original chunk. */
export function checkedAssembly(input: AssemblyInput, result: unknown[]) {
  const invalid = () => new HttpError(502, 'processing_output_invalid', '文件处理结果无效');
  const value = result[0] as { bytes?: number; sha256?: string; leading?: number[]; verified_chunk_v1?: unknown } | undefined;
  if (result.length !== 1 || value?.bytes !== input.bytes || value.sha256 !== input.sha256 ||
      !Array.isArray(value.leading) || value.leading.length !== Math.min(512, input.bytes) ||
      value.leading.some(x => !Number.isInteger(x) || x < 0 || x > 255)) throw invalid();
  const promote = Object.hasOwn(value, 'verified_chunk_v1');
  if (promote && (!input.verified_chunk_v1 || !isDeepStrictEqual(value.verified_chunk_v1, input.verified_chunk_v1) ||
      input.chunks.length !== 1 || input.chunks[0]!.bytes !== value.bytes || input.chunks[0]!.sha256 !== value.sha256)) throw invalid();
  return { bytes: value.bytes, sha256: value.sha256, leading: Buffer.from(value.leading), ...(promote && { promote: true }) };
}
