import { z } from 'zod';
import { ApiError, type FeraeClient, type SessionBinding, type operations, type Run as Snapshot } from '@ferae/client';
import { frontendLimits, type FileVersion, type Task } from '@ferae/client/platform';
import { mount } from './frame.js';

export type Version = operations['get_artifact_versions__id']['responses'][200]['content']['application/json'];
async function api<T>(binding: SessionBinding, path: string, init: RequestInit): Promise<T> {
  const response = await binding.request('/api/v1' + path, init);
  const value = await response.json();
  binding.signal.throwIfAborted();
  init.signal?.throwIfAborted();
  return value as T;
}

type Identity = operations['get_projects__projectId_plugins__id_frontend_status']['responses'][200]['content']['application/json'];
type Frontend = operations['get_projects__projectId_plugins__id_frontend']['responses'][200]['content']['application/json'];
type Result = operations['post_projects__projectId_plugins__id_frontend_invoke']['responses'][200]['content']['application/json'];
const hasVersion = (result: Result): result is Extract<Result, { version: unknown }> =>
  !!result.version && typeof result.version === 'object';
export type FrontendHost = {
  project: string; installationId: string; grantRevision: number; canWrite: boolean;
  onDirty: (value: boolean) => void; onClose: (reason: string) => void; onAccessChange: () => void;
};

const kind = z.string().regex(/^[a-z][a-z0-9._+-]{0,63}$/);
const identifier = z.string().min(1).max(100);
const target = { kind, base_id: z.uuid().nullable(), input_version_ids: z.array(z.uuid()).max(64) };
const requestSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('pick'), kinds: z.array(kind).max(32) }),
  z.strictObject({ op: z.literal('read'), version_id: z.uuid() }),
  z.strictObject({ op: z.literal('save'), ...target, text: z.string().min(1).max(frontendLimits.fieldBytes) }),
  z.strictObject({ op: z.literal('run'), ...target, tool: identifier, environment: identifier, version: identifier }),
  z.strictObject({ op: z.literal('task'), run_id: z.uuid() }),
  z.strictObject({ op: z.literal('cancel'), run_id: z.uuid() }),
]);
const callSchema = z.strictObject({
  type: z.literal('call'), id: z.int().positive(), request: requestSchema, confirmDraft: z.boolean(),
});
type Request = z.infer<typeof requestSchema>;
type Mutation = Extract<Request, { op: 'save' | 'run' | 'cancel' }>;
export type Prompt =
  | { op: 'pick'; accepts: (kind: string) => boolean; select: (version: Version) => void; reject: () => void }
  | { op: 'confirm'; id: number; request: Mutation; confirmDraft: boolean; confirm: (saved: boolean) => void; reject: () => void };

const types = new Map(Object.entries({
  markdown: 'text/markdown', md: 'text/markdown', draft: 'text/markdown', csv: 'text/csv',
  svg: 'image/svg+xml', json: 'application/json', txt: 'text/plain', text: 'text/plain',
}));
const isAllowed = (kind: string, allowed: string[]) => allowed.includes(types.get(kind) ?? '');
const path = (host: FrontendHost) => '/projects/' + encodeURIComponent(host.project) +
  '/plugins/' + encodeURIComponent(host.installationId) + '/frontend';
const noCache = { cache: 'no-store', redirect: 'error' } as const;
const statusInterval = 1500;
const textLimit = frontendLimits.fieldBytes;

async function hash(text: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
}

async function loadFrontend(host: FrontendHost, binding: SessionBinding) {
  const result = await api<Frontend>(binding, path(host), noCache);
  if (result.grant_revision !== host.grantRevision) throw new Error('授权已变更，请重新选择工作台。');
  if (result.id !== host.installationId || !result.source || result.source.length > textLimit ||
      new TextEncoder().encode(result.source).byteLength > textLimit || result.sha256 !== await hash(result.source)) {
    throw new Error('前端资源校验失败，请重新审阅当前插件版本。');
  }
  return result;
}

class Refused extends Error {}

// The host, never the worker, chooses the project, installation, and authority.
// All file and task capabilities are per mount and are discarded on unmount.
export async function mountExtension(
  client: Pick<FeraeClient, 'bindSession'>, frame: HTMLIFrameElement, selection: FrontendHost,
  show: (prompt: Prompt | null) => void, publish: (versionId: string) => void, lifetime?: AbortSignal,
): Promise<() => void> {
  const binding = client.bindSession(lifetime);
  const host = { ...selection };
  const frontend = await loadFrontend(host, binding);
  binding.signal.throwIfAborted();
  const stop = new AbortController();
  const { signal } = stop;
  const versions = new Set<string>();
  const runs = new Set<string>();
  const retries = new Map<string, string>();
  const identity: Identity = { id: frontend.id, package_id: frontend.package_id,
    grant_revision: frontend.grant_revision, sha256: frontend.sha256 };
  const tools = frontend.tools.map(({ tool, version, environment }) => ({ tool, version, environment }));
  const granted = frontend.can_write ?? host.canWrite;
  const canWrite = host.canWrite && granted;
  const capabilities = { canWrite, tools, inputs: frontend.inputs, outputs: frontend.outputs };
  const base = path(host);
  let busy = false;
  let lastId = 0;
  let timer: number;
  let checking: Promise<void> | undefined;
  let lastAccessCheck = performance.now();

  function exit(error: string) {
    if (signal.aborted) return;
    dispose();
    host.onClose(error);
  }
  function revoked(error: unknown) {
    if (signal.aborted) return;
    if (error instanceof Refused && error.message === 'project_access_changed') {
      host.onAccessChange();
      exit('项目编辑权限已变更，已关闭此工作台。请重新选择工作台。');
      return;
    }
    // A denied write or a required tool may surface the change before the
    // next status response. Refresh project controls only on that signal.
    if (error instanceof ApiError && [403, 404].includes(error.status)) host.onAccessChange();
    exit('插件已停用、授权发生变化或无法核实访问权限，已关闭此工作台。');
  }

  async function check() {
    const status = await api<Identity>(binding, base + '/status?access=1', {
      ...noCache, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    signal.throwIfAborted();
    if (status.can_write !== undefined && status.can_write !== granted) {
      throw new Refused('project_access_changed');
    }
    if (status.id !== identity.id || status.package_id !== identity.package_id ||
        status.grant_revision !== identity.grant_revision || status.sha256 !== identity.sha256) {
      throw new Refused('access_changed');
    }
    lastAccessCheck = performance.now();
  }
  // A successful invoke confirms the grant, but reads and task polling do
  // not prove that project editing is still allowed. Bound deferral even
  // while a worker is busy. Count from dispatch for slow replies.
  function recheckAfter(since: number) {
    if (signal.aborted || checking) return;
    const due = Math.min(since + statusInterval, lastAccessCheck + 2 * statusInterval);
    const remaining = due - performance.now();
    if (remaining <= 0) return;
    clearTimeout(timer);
    timer = window.setTimeout(monitor, remaining);
  }
  function monitor() {
    if (signal.aborted || checking) return;
    clearTimeout(timer);
    checking = check().catch(revoked).finally(() => {
      checking = undefined;
      recheckAfter(performance.now());
    });
  }

  function ask<T>(build: (accept: (answer: T) => void, reject: () => void) => Prompt) {
    signal.throwIfAborted();
    if (document.hidden) throw new Refused('gesture_required');
    return new Promise<T>((resolve, reject) => {
      function cancel() { reject(new Refused('user_denied')); }
      signal.addEventListener('abort', cancel, { once: true });
      show(build(
        answer => {
          signal.removeEventListener('abort', cancel);
          if (document.hidden) cancel();
          else resolve(answer);
        },
        () => { signal.removeEventListener('abort', cancel); cancel(); },
      ));
    }).finally(() => { if (!signal.aborted) show(null); });
  }
  function exported(row: Version): FileVersion {
    if (row.project_id !== host.project || !row.sealed_at) throw new Refused('invalid_version');
    const { id, artifact_id, kind, byte_size, sha256 } = row;
    versions.add(id);
    return { id, artifact_id, kind, byte_size, sha256 };
  }
  type Run = Pick<Snapshot, 'id' | 'project_id' | 'event_cursor' | 'stage' | 'status' | 'error_code' | 'result'>;
  function snapshot(row: Run, request: Extract<Request, { op: 'run' | 'task' | 'cancel' }>): Task {
    if (row.project_id !== host.project || (request.op !== 'run' && request.run_id !== row.id)) {
      throw new Refused('invalid_run');
    }
    const { id, status, stage, event_cursor, error_code } = row;
    runs.add(id);
    const result = row.result && { version_id: row.result.version_id, artifact_id: row.result.artifact_id };
    if (result && !versions.has(result.version_id)) {
      versions.add(result.version_id);
      publish(result.version_id);
    }
    return { id, status, stage, event_cursor, error_code, result };
  }
  async function invoke(request: Request, review: { id: number; confirmDraft: boolean; savedDraft: boolean }): Promise<unknown> {
    if (request.op === 'pick') {
      const accepts = (name: string) => isAllowed(name, frontend.inputs) &&
        (!request.kinds.length || request.kinds.includes(name));
      const row = await ask<Version>((select, reject) => ({ op: 'pick', accepts, select, reject }));
      if (!accepts(row.kind)) throw new Refused('invalid_kind');
      // No version metadata crosses the bridge before the user explicitly
      // selected it and we rechecked the still-active installation.
      const started = performance.now();
      try { await check(); } catch (error) { revoked(error); throw new Refused('access_changed'); }
      recheckAfter(started);
      return exported(row);
    }
    if (request.op === 'read' && !versions.has(request.version_id)) throw new Refused('version_denied');
    if ((request.op === 'task' || request.op === 'cancel') && !runs.has(request.run_id)) {
      throw new Refused('run_denied');
    }
    if (request.op === 'save' || request.op === 'run' || request.op === 'cancel') {
      if (!canWrite) throw new Refused('read_only');
      if (request.op !== 'cancel') {
        if (!isAllowed(request.kind, frontend.outputs)) throw new Refused('output_denied');
        if ((request.base_id && !versions.has(request.base_id)) ||
            request.input_version_ids.some(id => !versions.has(id))) throw new Refused('version_denied');
        if (request.op === 'run' && !tools.some(t => t.tool === request.tool && t.version === request.version &&
            t.environment === request.environment)) throw new Refused('tool_denied');
        if (request.op === 'save' && new TextEncoder().encode(request.text).byteLength > textLimit) {
          throw new Refused('too_large');
        }
      }
      review.savedDraft = await ask<boolean>((confirm, reject) => ({
        op: 'confirm', id: review.id, request, confirmDraft: review.confirmDraft, confirm, reject,
      }));
    }

    const signature = request.op === 'run' || request.op === 'save' ? await hash(JSON.stringify(request)) : '';
    const key = retries.get(signature) ?? crypto.randomUUID();
    if (signature) retries.set(signature, key);
    signal.throwIfAborted();
    const started = performance.now();
    const result = await api<Result>(binding, base + '/invoke', {
      ...noCache, signal, method: 'POST', body: JSON.stringify({ ...identity, request }),
      headers: { 'Content-Type': 'application/json', ...(signature && { 'Idempotency-Key': key }) },
    });
    signal.throwIfAborted();
    recheckAfter(started);
    if (request.op === 'read') {
      if (!hasVersion(result) || typeof result.text !== 'string' || result.version.id !== request.version_id ||
          result.text.length > textLimit || result.version.byte_size > textLimit ||
          new TextEncoder().encode(result.text).byteLength !== result.version.byte_size ||
          await hash(result.text) !== result.version.sha256) throw new Refused('invalid_content');
      return { version: exported(result.version), text: result.text };
    }
    if (request.op === 'save') {
      if (!hasVersion(result)) throw new Refused('invalid_version');
      if (result.version.kind !== request.kind || result.version.sha256 !== await hash(request.text) ||
          result.version.byte_size !== new TextEncoder().encode(request.text).byteLength) throw new Refused('invalid_content');
      signal.throwIfAborted();
      const row = exported(result.version);
      publish(row.id);
      retries.delete(signature);
      return row;
    }
    if (hasVersion(result) || !result.run) throw new Refused('invalid_run');
    const task = snapshot(result.run, request);
    if (signature) retries.delete(signature);
    return task;
  }

  const unmount = mount(frame, frontend.source, capabilities, (message, reply) => {
    const parsed = callSchema.safeParse(message);
    if (!parsed.success || parsed.data.id <= lastId) { exit('插件通信协议不符合要求。'); return; }
    const { id, request, confirmDraft } = parsed.data;
    lastId = id;
    if (busy) { reply({ type: 'reply', id, error: 'busy' }); return; }
    busy = true;
    const review = { id, confirmDraft, savedDraft: false };
    void invoke(request, review).then(value => {
      if (!signal.aborted) reply({ type: 'reply', id, value, savedDraft: review.savedDraft });
    }).catch(error => {
      if (signal.aborted) return;
      if (error instanceof ApiError && ([401, 403, 404].includes(error.status) ||
          ['plugins_disabled', 'access_changed', 'plugin_unavailable', 'plugin_not_enabled', 'grant_changed'].includes(error.code))) {
        revoked(error);
        return;
      }
      // Never reflect server details, URLs, or unexpected exceptions to the package.
      const code = error instanceof Refused ? error.message : error instanceof ApiError ? error.code : 'request_failed';
      reply({ type: 'reply', id, error: /^[a-z_]{1,64}$/.test(code) ? code : 'request_failed' });
    }).finally(() => { busy = false; });
  }, () => exit('插件未能在隔离环境中正常运行。'), host.onDirty);
  function sessionEnded() { exit('会话已结束，已关闭此工作台。'); }
  function dispose() {
    if (signal.aborted) return;
    binding.signal.removeEventListener('abort', sessionEnded);
    stop.abort();
    clearTimeout(timer);
    window.removeEventListener('focus', monitor);
    document.removeEventListener('visibilitychange', monitor);
    unmount();
    show(null);
    host.onDirty(false);
    versions.clear();
    runs.clear();
    retries.clear();
  }
  binding.signal.addEventListener('abort', sessionEnded, { once: true });
  window.addEventListener('focus', monitor);
  document.addEventListener('visibilitychange', monitor);
  monitor();
  return dispose;
}
