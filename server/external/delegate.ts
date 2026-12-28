import { z } from 'zod';
import { uuid } from '../validation.js';
import { HttpError } from '../errors.js';
import { callRemoteTool, type McpConnection, type McpTool } from '../plugins/mcp.js';
import { digest } from '../research/text.js';
import { checkDispatchEnabled } from '../runs/dispatch-refusal.js';
import type { Dispatch, Executor, Handle, Report } from '../runs/executor.js';
import type { ToolBinding } from './guard.js';

const bytesLimit = 256 * 1024;
type Action = 'submit' | 'lookup' | 'cancel';
export interface AgentOptions extends ToolBinding {
  /** Host-owned user, project and remote tool binding. No URL from a model. */
  binding: { user_id: string; project_id: string };
  remoteTool: string;
  /** Only choose true if task_id is a durable remote idempotency key. */
  idempotent?: boolean;
  enabled: () => boolean;
  connection: (handle: Handle, action: Action) => Promise<McpConnection>;
}

const text = { type: 'string' };
const file = {
  type: 'object', additionalProperties: false, required: ['version_id', 'kind', 'sha256', 'data_base64'],
  properties: { version_id: text, kind: text, sha256: text, data_base64: text },
};
const inputSchema = {
  type: 'object', additionalProperties: false, required: ['action', 'task_id'],
  properties: {
    task_id: text, action: { type: 'string', enum: ['submit','lookup','cancel'] }, output_kind: text,
    files: { type: 'array', items: file, maxItems: 64 },
  },
};

const response = z.discriminatedUnion('status', [
  z.strictObject({ task_id: z.uuid(), status: z.enum(['running','failed','missing','unknown','cancelled']) }),
  z.strictObject({
    task_id: z.uuid(), status: z.literal('succeeded'), data_base64: z.string().max(Math.ceil(bytesLimit / 3) * 4),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
]);

async function readFiles(request: Dispatch) {
  const files = [];
  let remaining = bytesLimit;
  for (const id of request.input.input_version_ids) {
    const row = await request.describe(id);
    if (row.byte_size > remaining) throw new HttpError(413, 'artifact_too_large', '外部 Agent 输入超出发送预算');
    const parts = [];
    for await (const chunk of request.read(id)) {
      remaining -= chunk.length;
      if (remaining < 0) throw new HttpError(413, 'artifact_too_large', '外部 Agent 输入超出发送预算');
      parts.push(chunk);
    }
    const bytes = Buffer.concat(parts);
    if (row.id !== id || row.project_id !== request.project_id || row.byte_size !== bytes.length || digest(bytes) !== row.sha256)
      throw new HttpError(422, 'invalid_input', '外部 Agent 的输入版本校验失败');
    files.push({ version_id: id, kind: row.kind, sha256: row.sha256, data_base64: bytes.toString('base64') });
  }
  return files;
}

/** Host opt-in adapter for agents implementing the bounded task protocol.
 * Durable retries, leases, cancellation and publication remain in server/runs. */
export function mcpAgentExecutor(options: AgentOptions): Executor {
  const { tool, version, environment, remoteTool } = options;
  const binding = Object.freeze({
    user_id: uuid(options.binding.user_id).toLowerCase(),
    project_id: uuid(options.binding.project_id).toLowerCase(),
  });
  const definition: McpTool = { name: remoteTool, inputSchema, description: 'One delegated task identified by task_id' };
  function checkIdentity(handle: Handle) {
    handle.signal.throwIfAborted();
    if (handle.user_id !== binding.user_id || handle.project_id !== binding.project_id)
      throw new HttpError(403, 'agent_binding', '外部 Agent 未绑定此用户和项目');
  }
  async function send(handle: Handle, action: Action, args: Record<string, unknown> = {}): Promise<Report> {
    checkIdentity(handle);
    const connection = await options.connection(handle, action);
    const answer = await callRemoteTool({
      ...connection,
      beforeSend: async () => {
        await connection.beforeSend?.();
        if (action !== 'cancel') {
          checkDispatchEnabled(options.enabled(), '外部 Agent 已停用');
          if (!handle.authorize) throw new HttpError(403, 'agent_binding', '需要重新验证运行授权');
          await handle.authorize();
        }
      },
    }, definition, { action, task_id: handle.run_id, ...args }, {
      signal: handle.signal, timeout_ms: 10_000, egress_bytes: 480_000, max_output_bytes: 400_000,
    });
    // An uncertain send/invalid reply never proves absence. Only an explicit
    // lookup response may permit retry under the executor's idempotency policy.
    if (answer.error || answer.truncated) return { status: 'unknown' };
    let value: unknown;
    try { value = JSON.parse(answer.text); } catch { return { status: 'unknown' }; }
    const result = response.safeParse(value);
    if (!result.success || result.data.task_id !== handle.run_id) return { status: 'unknown' };
    const data = result.data;
    // A cancellation can arrive before a delayed submit is committed. Missing
    // is a snapshot, not a durable promise to reject that submit.
    if (action === 'cancel') return { status: data.status === 'cancelled' ? 'failed' : 'unknown' };
    if (data.status === 'missing' && action !== 'lookup') return { status: 'unknown' };
    if (data.status !== 'succeeded')
      return { status: data.status === 'cancelled' ? 'failed' : data.status, external_id: handle.run_id };
    const bytes = Buffer.from(data.data_base64, 'base64');
    if (bytes.length > bytesLimit || bytes.toString('base64') !== data.data_base64 || digest(bytes) !== data.sha256)
      throw new HttpError(422, 'invalid_output', '外部 Agent 返回了无效内容');
    return {
      status: 'succeeded', external_id: handle.run_id, content: { byte_size: bytes.length, sha256: data.sha256 },
      bytes: (async function* () { yield bytes; })(),
    };
  }
  return {
    tool, version, environment, binding, idempotent: options.idempotent === true, enabled: options.enabled,
    async submit(request) {
      checkIdentity(request);
      return send(request, 'submit', { files: await readFiles(request), output_kind: request.input.kind });
    },
    lookup: handle => send(handle, 'lookup'),
    async cancel(handle) {
      const answer = await send(handle, 'cancel');
      if (answer.status === 'unknown') throw new HttpError(502, 'cancel_unknown', '远端尚未确认取消');
    },
  };
}
