import { WasmUnavailableError } from './wasm.js';
import type { FileDigest } from './uploads/types.js';
import { digestFile } from './uploads/hash-core.js';

/** Hashing stays outside the UI thread and is immediately terminable on pause/logout. */
export function hashFile(file: File, chunkBytes: number, progress: (bytes: number) => void, signal: AbortSignal): Promise<FileDigest> {
  signal.throwIfAborted();
  if (typeof Worker === 'undefined' || file.size < 1024 * 1024) return digestFile(file, chunkBytes, progress, signal);
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./hash-worker.js', import.meta.url), { type: 'module' });
    const finish = (): void => { signal.removeEventListener('abort', abort); worker.terminate(); };
    const abort = (): void => { finish(); reject(signal.reason ?? new DOMException('已暂停上传', 'AbortError')); };
    signal.addEventListener('abort', abort, { once: true });
    worker.onmessage = (event: MessageEvent<{ kind: string; bytes?: number; result?: FileDigest; message?: string }>): void => {
      const data = event.data;
      if (data.kind === 'progress') progress(data.bytes ?? 0);
      else if (data.kind === 'result' && data.result) { finish(); resolve(data.result); }
      else if (data.kind === 'wasm-unavailable') { finish(); reject(new WasmUnavailableError()); }
      else if (data.kind === 'error') { finish(); reject(new Error(data.message)); }
    };
    worker.onerror = (): void => { finish(); reject(new Error('文件校验线程未能运行，请检查 hash-worker.js 的同源地址、JavaScript 类型与页面 CSP 的 worker-src。')); };
    worker.postMessage({ file, chunkBytes });
  });
}
