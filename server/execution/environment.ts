import { createHash } from 'node:crypto';
import { HttpError } from '../errors.js';
import { execute, type Binding } from './client.js';

export type AuthorizedBinding = Binding & { owner: string };
type Resolve = (environment: string) => Promise<AuthorizedBinding>;
type State = 'running' | 'succeeded' | 'failed' | 'cancelled';
type Run = { id: string; program: string; args: string[]; inputs: Record<string, Uint8Array>; outputs: string[]; threads?: number };
type Capabilities = {
  id: string; connection: 'local' | 'ssh'; runtime: 'workspace' | 'container' | 'vm'; programs: string[];
};

/**
 * Structural implementation of Agent Workbench Environment. The trusted host
 * resolves authorization for every call. Only server-authored tools may submit
 * programs. Neither the tool registry nor the client receives the binding.
 */
export class LinuxEnvironment {
  constructor(private readonly resolve: Resolve, private readonly beforeSend?: () => Promise<void>) {}

  private async call<T>(environment: string, op: string, task?: string, extra?: { spec?: unknown; name?: string }) {
    const binding = await this.resolve(environment);
    if (binding.id !== environment) throw new HttpError(404, 'environment_unknown', '未知环境');
    // Resolution may have waited for a lock. Recheck the run after that wait,
    // including every separate status/fetch call made by collect().
    if (this.beforeSend) await this.beforeSend();
    try {
      const result = await execute<T>({ ...binding, op, task, agent: true, ...extra });
      await this.resolve(environment);
      return result;
    } catch (reason) {
      if (reason instanceof HttpError && reason.code === 'EXECUTION_REJECTED') {
        // A positive denial from the broker is terminal even when the project
        // still has its local environment record. Transport errors stay unknown.
        if (reason.message === 'Target not granted' || reason.message === 'Runtime not granted')
          throw new HttpError(403, 'access_changed', '执行环境授权已撤销');
        if (reason.message === 'Container limits not verified by cgroup v2')
          throw new HttpError(409, 'resource_unavailable', '当前容器无法确认配置的资源上限');
        const code = new Map([
          ['Task ID conflict','run_conflict'], ['Task not found','run_unknown'],
          ['Invalid run filename','invalid_filename'], ['program_denied','program_denied'],
          ['program_unavailable','program_unavailable'],
        ]).get(reason.message);
        if (code) throw new HttpError(code === 'run_unknown' ? 404 : code === 'run_conflict' ? 409 : 400, code, code);
      }
      throw reason;
    }
  }

  capabilities(environment: string) {
    return this.call<Capabilities>(environment, 'programs');
  }

  async submit(environment: string, { id, program, args, outputs, inputs, threads }: Run) {
    const encoded = Object.fromEntries(Object.entries(inputs).map(([name, bytes]) =>
      [name, Buffer.from(bytes).toString('base64')]));
    // Keep old task identities byte-compatible at the one-thread default.
    const spec = { program, args, outputs, inputs: encoded, ...(threads !== undefined && threads !== 1 ? { threads } : {}) };
    if (Buffer.byteLength(JSON.stringify(spec)) > 2 * 1024 ** 2) {
      throw new HttpError(413, 'input_too_large', '执行输入超过 2 MiB');
    }
    await this.call(environment, 'run', id, { spec });
  }

  async status(environment: string, id: string): Promise<State> {
    const { state } = await this.call<{ state: State | 'interrupted' }>(environment, 'status', id);
    return state === 'interrupted' ? 'failed' : state;
  }

  async cancel(environment: string, id: string) {
    await this.call(environment, 'cancel', id);
  }

  async collect(environment: string, id: string) {
    const { state, outputs } = await this.call<{ state: string; outputs: string[] }>(environment, 'status', id);
    if (state !== 'succeeded') throw new HttpError(409, 'run_incomplete', '任务尚未成功');
    const files: Record<string, Uint8Array> = Object.create(null);
    for (const name of outputs) {
      const result = await this.call<{ content: string; sha256: string }>(environment, 'fetch', id, { name });
      const bytes = Buffer.from(result.content, 'base64');
      if (createHash('sha256').update(bytes).digest('hex') !== result.sha256) {
        throw new HttpError(502, 'artifact_mismatch', '文件内容校验失败');
      }
      files[name] = bytes;
    }
    return files;
  }
}
