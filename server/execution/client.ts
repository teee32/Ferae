import { feraeSetting } from '../environment.js';
import { createConnection } from 'node:net';
import { HttpError } from '../errors.js';

export type Binding = { id: string; target: string; mode: string; directory: string };
export type ExecutionRequest = Partial<Binding> & {
  owner: string; op: string; agent?: boolean; task?: string; spec?: unknown; name?: string; confirm?: string;
};

/** A private newline-delimited RPC. No SSH keys, host addresses or engine sockets in Fastify. */
export function execute<T = Record<string, unknown>>(request: ExecutionRequest): Promise<T> {
  const path = feraeSetting('EXECUTION_SOCKET');
  if (!path) throw new HttpError(503, 'EXECUTION_DISABLED', '尚未配置科研执行服务');
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    const chunks: Buffer[] = [];
    let size = 0;
    const fail = () => {
      socket.destroy();
      reject(new HttpError(502, 'EXECUTION_UNAVAILABLE', '执行服务连接失败，请按原任务 ID 查询或重试'));
    };
    socket.setTimeout(240_000, fail);
    socket.on('error', fail);
    socket.once('connect', () => socket.write(JSON.stringify(request) + '\n'));
    socket.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 12 * 1024 * 1024) return fail();
      chunks.push(chunk);
    });
    socket.once('end', () => {
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString());
        if (value.error && value.unavailable) reject(new HttpError(502, 'EXECUTION_UNAVAILABLE', String(value.error).slice(0, 300)));
        else if (value.error) reject(new HttpError(409, 'EXECUTION_REJECTED', String(value.error).slice(0, 300)));
        else resolve(value);
      } catch { fail(); }
    });
  });
}
