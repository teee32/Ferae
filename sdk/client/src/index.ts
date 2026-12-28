import { Transport, type ClientOptions, type Requester } from './api.js';
import type { operations } from './generated-api.js';
import { authentication } from './auth.js';
import { credentials } from './credentials.js';
import { streams } from './events.js';
import { memory } from './memory.js';
import { connectReading } from './domain/reading.js';
import { connectPluginAdmin } from './domain/plugin-admin.js';
import { UploadStore } from './uploads/store.js';
import { ImportBatchStore } from './uploads/batches.js';
import type { UploadTarget, UploadResult } from './uploads/types.js';

export type * from './memory.js';
export type { paths, components, operations } from './generated-api.js';
export type { Session, SignedInSession, ClientOptions } from './api.js';
export { ApiError } from './api.js';
export type { Registration } from './auth.js';
export type { Job, Run, ConversationEvent, ConversationInput, EventFrame, WatchOptions } from './events.js';
export type {
  VaultInput, UnlockMethod, IdentityReference, VaultShare, ProviderInput, ProviderUpdate, ProviderRevision, ExecutionPermission,
} from './credentials.js';
export * as vault from './crypto/vault.js';
export * as directProvider from './crypto/direct-provider.js';
export * as protocol from './protocol/index.js';
export { DomainError, connect as connectWorkbench } from './domain/client.js';
export { connectReading } from './domain/reading.js';
export { connectPluginAdmin } from './domain/plugin-admin.js';
export type { AgentGroup, AgentGroupInput, AgentEvent, AgentAction } from './domain/agent-types.js';
export { resumable } from './uploads/store.js';
export { WasmUnavailableError } from './wasm.js';
export { digestFile } from './uploads/hash-core.js';
export type * from './uploads/types.js';
export type { ImportBatch, ImportItem } from './uploads/batches.js';

export type ServiceCapabilities = operations['get_system_capabilities']['responses'][200]['content']['application/json'];
export interface SessionBinding {
  readonly signal: AbortSignal;
  readonly request: Requester;
}

export interface FeraeClient extends ReturnType<typeof streams> {
  readonly baseUrl: string;
  readonly api: Transport['api'];
  readonly auth: ReturnType<typeof authentication>;
  readonly credentials: ReturnType<typeof credentials>;
  /** Personal long-term memory. Project workflow memory stays at project(id).memory. */
  readonly memory: ReturnType<typeof memory>;
  readonly uploads: UploadStore;
  readonly imports: ImportBatchStore;
  capabilities(options?: { projectId?: string; signal?: AbortSignal }): Promise<ServiceCapabilities>;
  /** Bind a trusted host to this exact session without exposing the CSRF token. */
  bindSession(signal?: AbortSignal): SessionBinding;
  /** For binary, multipart and conditional requests. Include /api/v1 in the path. */
  request: Requester;
  fileHeaders(path: string): Record<string, string>;
  /** No bytes are persisted by the SDK. Abort pauses, cancel(key) discards the session. */
  upload(file: File, target?: UploadTarget, options?: { signal?: AbortSignal }): Promise<UploadResult>;
  /** Scoped clients expire when their session or caller signal ends. */
  project(id: string, signal?: AbortSignal): ReturnType<typeof connectReading>;
  pluginAdmin(signal?: AbortSignal): ReturnType<typeof connectPluginAdmin>;
  /** Clear local state and stop pending requests. Use auth.logout() to revoke a server session. */
  close(): void;
}

export function createFeraeClient(options: ClientOptions = {}): FeraeClient {
  const transport = new Transport(options, () => {
    secrets.lock();
    imports.clear();
    uploads.clear();
  });
  const secrets = credentials(transport);
  const subscriptions = streams(transport);
  const onPageHide = () => secrets.lock();
  const transfer = <T>(path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    const timeout = AbortSignal.timeout(120_000);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return transport.json<T>('/api/v1' + path, { ...init, signal, headers });
  };
  const uploads = new UploadStore(transfer);
  const imports = new ImportBatchStore(transfer, uploads);
  const scoped = (signal?: AbortSignal): SessionBinding => {
    transport.requireToken();
    const active = transport.bind(signal);
    active.throwIfAborted();
    const request: Requester = async (path, init = {}) => {
      active.throwIfAborted();
      const combined = init.signal ? AbortSignal.any([active, init.signal]) : active;
      return transport.request(path, { ...init, signal: combined });
    };
    return Object.freeze({ signal: active, request });
  };
  const close = () => {
    if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageHide);
    options.signal?.removeEventListener('abort', close);
    transport.close();
  };
  if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide);
  if (options.signal?.aborted) close();
  else options.signal?.addEventListener('abort', close, { once: true });

  return {
    baseUrl: transport.baseUrl,
    api: transport.api,
    auth: authentication(transport),
    credentials: secrets,
    memory: memory(transport, subscriptions),
    uploads,
    imports,
    capabilities({ projectId, signal } = {}) {
      const query = projectId === undefined ? '' : '?' + new URLSearchParams({ project_id: projectId });
      return transport.json<ServiceCapabilities>('/api/v1/system/capabilities' + query, { signal, cache: 'no-store' });
    },
    bindSession: scoped,
    request: transport.request,
    fileHeaders: path => transport.fileHeaders(path),
    async upload(file, target = {}, { signal } = {}) {
      const active = transport.bind(signal);
      const key = await uploads.start(file, target, active);
      return uploads.waitForResult(key, active);
    },
    project: (project_id, signal) => connectReading({ ...scoped(signal), project_id, events: subscriptions.events }),
    pluginAdmin: signal => connectPluginAdmin(scoped(signal)),
    ...subscriptions,
    close,
  };
}
