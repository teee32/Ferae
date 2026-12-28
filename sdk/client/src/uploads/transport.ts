import { ApiError } from '../api.js';
export { retryAfter } from '../api.js';

export class UploadHttpError extends ApiError {
  constructor(error: ApiError, retryAfterMs: number | null) {
    super(error.status, error.code, error.message, retryAfterMs);
  }
}

export function retryable(error: unknown): boolean {
  return error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError')
    || (error instanceof ApiError && [408, 429, 500, 502, 503, 504].includes(error.status));
}
export function waitForUpload(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = (): void => { clearTimeout(timer); reject(signal.reason ?? new DOMException('已暂停上传', 'AbortError')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}
/** Three retries after the initial attempt; only idempotent upload operations use this. */
export async function withUploadRetry<T>(operation: () => Promise<T>, signal: AbortSignal, wait = waitForUpload): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try { return await operation(); }
    catch (error) {
      if (signal.aborted || attempt >= 3 || !retryable(error)) throw error;
      const delay = error instanceof ApiError ? error.retryAfterMs : null;
      await wait(delay ?? 500 * 2 ** attempt, signal);
    }
  }
}
