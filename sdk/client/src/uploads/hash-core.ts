import { explainWasmFailure } from '../wasm.js';
import { createSHA256, sha256 } from 'hash-wasm';
import type { FileDigest } from './types.js';

/** Read one bounded slice at a time; never make a full-file ArrayBuffer. */
export async function digestFile(file: Blob, chunkBytes: number, progress: (bytes: number) => void, signal?: AbortSignal): Promise<FileDigest> {
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > 16 * 1024 * 1024) throw new Error('无效的上传分块大小');
  const complete = await createSHA256().catch(explainWasmFailure);
  complete.init();
  const chunks: string[] = [];
  for (let offset = 0; offset < file.size; offset += chunkBytes) {
    signal?.throwIfAborted();
    const bytes = new Uint8Array(await file.slice(offset, offset + chunkBytes).arrayBuffer());
    signal?.throwIfAborted();
    complete.update(bytes);
    chunks.push(await sha256(bytes));
    progress(Math.min(file.size, offset + bytes.length));
  }
  signal?.throwIfAborted();
  return { sha256: complete.digest('hex'), chunks };
}
