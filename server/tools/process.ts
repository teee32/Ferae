import { spawn } from 'node:child_process';
import { HttpError } from '../errors.js';

/** Bounded output and process lifetime. Never invokes a shell. */
export async function runProcess(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeout?: number; maxOutput?: number } = {}): Promise<string> {
  options.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    let output = ''; let bytes = 0; let failure: Error | undefined;
    const stop = (error: Error) => {
      failure ??= error;
      try { if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { /* The process may already have exited. */ }
    };
    const abort = () => stop(new HttpError(499, 'tool_cancelled', '工具任务已取消'));
    const timeout = setTimeout(() => stop(new HttpError(504, 'tool_timeout', '文档工具运行超时，请缩小文件后重试')), options.timeout ?? 90_000);
    options.signal?.addEventListener('abort', abort, { once: true });
    const collect = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > (options.maxOutput ?? 256 * 1024)) { stop(new HttpError(413, 'tool_output_limit', '工具输出超过限制')); return; }
      output += chunk.toString('utf8');
    };
    child.stdout.on('data', collect); child.stderr.on('data', collect);
    const cleanup = () => { clearTimeout(timeout); options.signal?.removeEventListener('abort', abort); };
    child.on('error', (error) => { cleanup(); reject(error); });
    child.on('close', (code) => {
      cleanup();
      if (failure) reject(failure);
      else if (code !== 0) {
        const error = new HttpError(422, 'tool_failed', '文档工具未能完成操作，请检查文件是否损坏、加密或缺少字体；原文件已保留');
        // Local diagnosis only; never include document/tool output in HTTP errors or ordinary logs.
        Object.defineProperty(error, 'diagnostic', { value: output.slice(-16000), enumerable: false });
        reject(error);
      }
      else resolve(output);
    });
  });
}
