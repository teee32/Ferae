import { feraeSetting } from '../environment.js';
import { createHash } from 'node:crypto';
import { linuxToolCost, type ToolResources } from '../scheduling/external.js';
import { db } from '../db.js';
import { HttpError } from '../errors.js';
import { externalCancelRequested } from '../runs/cancellation.js';
import { canonicalJson, digest } from '../research/text.js';
import { checkDispatchEnabled } from '../runs/dispatch-refusal.js';
import type { Dispatch, Executor, Handle, Report } from '../runs/executor.js';
import type { User } from '../types.js';
import { uuid } from '../validation.js';
import { execute } from './client.js';
import { readingEnvironment } from './reading.js';

type Scope = { user_id: string; project_id: string };
export type LinuxTool = {
  binding: Scope; inputKinds?: string[];
  resources?: ToolResources;
  requireMode?: 'workspace' | 'container' | 'vm';
  tool: string; version: string; environment: string; environmentId: string;
  program: string; args: string[]; inputNames: string[]; output: string; kind: string;
  enabled(): boolean;
};
export type LinuxTarget = Pick<LinuxTool, 'binding' | 'requireMode' | 'tool' | 'version' | 'environment' | 'environmentId'>;
type RunContext = User & { run_id: string; project_id: string; environment_id: string;
  target: string; directory: string; mode: string; retired: boolean };

async function context(handle: Handle, target: LinuxTarget, cancel = false) {
  handle.signal.throwIfAborted();
  const { binding, environmentId, tool, version, environment } = target;
  if (handle.user_id !== binding.user_id || handle.project_id !== binding.project_id ||
      (handle.external_id !== null && handle.external_id !== handle.run_id)) {
    throw new HttpError(403, 'access_changed', '环境与运行归属不匹配');
  }
  const { rows } = await db.query<RunContext>(`SELECT j.id AS run_id,j.project_id,j.user_id AS id,u.workspace_id,u.name,u.role,
    e.id AS environment_id,e.target,e.directory,e.mode,e.deleted_at IS NOT NULL AS retired FROM research_jobs j
    JOIN executor_runs x ON x.job_id=j.id
    JOIN users u ON u.id=j.user_id
    JOIN research_environments e ON e.project_id=j.project_id AND e.owner_id=j.user_id
    WHERE j.id=$1 AND j.queue='external' AND j.kind='external_run' AND e.id=$2
      AND (e.deleted_at IS NULL OR (e.target='' AND e.directory=''))
      AND x.dispatched_at IS NOT NULL AND x.environment_id=$2 AND x.bound_environment_id=$2
      AND (x.external_id IS NULL OR x.external_id=j.id::text)
      AND j.user_id=$7 AND j.project_id=$8
      AND j.payload->>'tool'=$3 AND j.payload->>'version'=$4 AND j.payload->>'environment'=$5
      AND (($6=true AND x.cancel_sent_at IS NULL AND j.result IS NULL AND ${externalCancelRequested})
        OR ($6=false AND j.status='running' AND NOT j.cancel_requested AND u.active))`,
  [uuid(handle.run_id), uuid(environmentId), tool, version, environment, cancel,
    uuid(binding.user_id), uuid(binding.project_id)]);
  if (!rows[0] || (target.requireMode && rows[0].mode !== target.requireMode)) throw new HttpError(403, 'access_changed', '环境与运行归属不匹配');
  if (rows[0].retired && !cancel) throw new HttpError(409, 'tool_unavailable', '执行环境已删除');
  return rows[0];
}

/** Other trusted adapters can reuse the same reserved run and personal host.
 * The caller's hook must recheck its lease, grants and enabled state. */
export async function linuxRunEnvironment(handle: Handle, target: LinuxTarget, beforeSend: () => Promise<void>) {
  if (!handle.authorize || !beforeSend) throw new HttpError(403, 'access_changed', '缺少当前任务的执行授权');
  const actor = await context(handle, target);
  return readingEnvironment(actor, actor.project_id, actor.environment_id, beforeSend);
}

/** Stop an already reserved Linux task after revocation. Never restore the
 * writer grant or let the caller choose a command, directory or remote ID. */
export async function cancelLinuxRun(handle: Handle, target: LinuxTarget): Promise<void> {
  const row = await context(handle, target, true);
  handle.signal.throwIfAborted();
  if (row.retired) return; // The broker confirmed deletion and erased the private target.
  const { state } = await execute<{ state: string }>({ op: 'cancel', agent: true, task: row.run_id,
    id: row.environment_id, target: row.target, mode: row.mode, directory: row.directory, owner: row.id });
  if (!['cancelled', 'succeeded', 'failed', 'interrupted'].includes(state)) {
    throw new HttpError(502, 'EXECUTION_UNAVAILABLE', '尚未确认执行任务已经停止');
  }
}

/** Adapter for server/runs/Executor. Register only trusted code and a public
 * environment alias. The actual binding is never returned by /run-tools. */
export function linuxExecutor(config: LinuxTool): Executor {
  const environment = uuid(config.environmentId).toLowerCase();
  const { tool, version } = config;
  const resources = linuxToolCost(config.program, config.resources);
  const command = Object.freeze({
    environmentId: environment, requireMode: config.requireMode, program: config.program,
    args: Object.freeze([...config.args]), inputNames: Object.freeze([...config.inputNames]),
    inputKinds: config.inputKinds && Object.freeze([...config.inputKinds]), output: config.output, kind: config.kind,
  });
  if (command.inputKinds && command.inputKinds.length !== command.inputNames.length) throw new Error('Invalid input kinds');
  if (new Set(command.inputNames).size !== command.inputNames.length) throw new Error('Duplicate input names');
  const binding = Object.freeze({
    user_id: uuid(config.binding.user_id).toLowerCase(), project_id: uuid(config.binding.project_id).toLowerCase(),
    environment_id: environment, configuration_hash: digest(canonicalJson(command)),
  });
  const target = Object.freeze({ binding, requireMode: command.requireMode, tool, version, environment: config.environment, environmentId: environment });
  const enabled = () => Boolean(feraeSetting('EXECUTION_SOCKET')) && config.enabled();

  async function report(handle: Handle, request?: Dispatch): Promise<Report> {
    try {
      checkDispatchEnabled(enabled());
      const authorize = handle.authorize;
      if (!authorize) throw new HttpError(403, 'access_changed', '缺少当前任务的执行授权');
      const actor = await context(handle, target);
      const id = actor.run_id;
      if (command.requireMode && actor.mode !== command.requireMode) return { status: 'failed' };
      const host = readingEnvironment(actor, actor.project_id, environment, async () => {
        handle.signal.throwIfAborted();
        await authorize();
        handle.signal.throwIfAborted();
        checkDispatchEnabled(enabled());
      });
      if (request) {
        const pins = request.input.input_version_ids;
        if (pins.length !== command.inputNames.length || request.input.tool !== tool ||
            request.input.version !== version || request.input.environment !== target.environment ||
            request.input.kind !== command.kind || request.input.project_id !== actor.project_id) return { status: 'failed' };
        const inputs: Record<string, Buffer> = Object.create(null);
        let size = 0;
        for (const [index, pin] of pins.entries()) {
          const version = await request.describe(pin);
          if (version.project_id !== binding.project_id || version.id !== pin ||
              (command.inputKinds && version.kind !== command.inputKinds[index])) return { status: 'failed' };
          if (size + version.byte_size > 1500000) throw new HttpError(413, 'artifact_too_large', '输入超过执行器上限');
          const parts: Buffer[] = [];
          const digest = createHash('sha256');
          const offset = size;
          for await (const chunk of request.read(pin)) {
            handle.signal.throwIfAborted();
            size += chunk.byteLength;
            if (size > 1500000) throw new HttpError(413, 'artifact_too_large', '输入超过执行器上限');
            digest.update(chunk);
            parts.push(chunk);
          }
          if (size - offset !== version.byte_size || digest.digest('hex') !== version.sha256) return { status: 'failed' };
          inputs[command.inputNames[index]] = Buffer.concat(parts, version.byte_size);
        }
        handle.signal.throwIfAborted();
        checkDispatchEnabled(enabled());
        await host.submit(environment, { id, program: command.program, args: [...command.args], inputs, outputs: [command.output], threads: resources.cpuCores });
        return { status: 'running', external_id: id };
      }
      const state = await host.status(environment, id);
      if (state === 'running') return { status: 'running', external_id: id };
      if (state !== 'succeeded') return { status: 'failed', external_id: id };
      handle.signal.throwIfAborted();
      const files = await host.collect(environment, id);
      const bytes = files[command.output];
      if (!bytes) return { status: 'failed' };
      return { status: 'succeeded', external_id: id, tool_calls: 1,
        content: { byte_size: bytes.length, sha256: digest(bytes) },
        bytes: (async function* () { handle.signal.throwIfAborted(); yield bytes; })() };
    } catch (error) {
      handle.signal.throwIfAborted();
      if (error instanceof HttpError) {
        // The environment can retire between the initial check and collection.
        // Reclassify only a matching, confirmed deletion. Other denials stand.
        if (error.code === 'environment_unknown') await context(handle, target);
        if (error.statusCode === 404 && error.code === 'run_unknown') return { status: 'missing' };
        if (error.code !== 'EXECUTION_UNAVAILABLE' && error.code !== 'EXECUTION_REJECTED') throw error;
      }
      return { status: 'unknown' };
    }
  }

  return {
    tool, version, binding, resources, environment: target.environment, idempotent: true, enabled,
    submit: (request: Dispatch) => report(request, request),
    lookup: (handle: Handle) => report(handle),
    cancel: (handle: Handle) => cancelLinuxRun(handle, target),
  };
}
