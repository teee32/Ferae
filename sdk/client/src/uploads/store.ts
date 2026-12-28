import { ApiError, errorMessage, jsonRequest } from '../api.js';
import { hashFile } from '../hash-file.js';
import { UploadHttpError, waitForUpload, withUploadRetry } from './transport.js';
import type { FileDigest, UploadCapabilities, UploadEntry, UploadSession, UploadSnapshot, UploadTarget, UploadResult } from './types.js';

type Requester = <T>(path: string, options?: RequestInit) => Promise<T>;
type HashFile = (file: File, bytes: number, progress: (bytes: number) => void, signal: AbortSignal) => Promise<FileDigest>;
interface Task {
  entry: UploadEntry;
  file?: File;
  digest?: FileDigest;
  digestChunkBytes?: number;
  controller?: AbortController;
  running?: Promise<void>;
  createAttempted?: boolean;
  failure?: Error;
}
const terminal = (status: UploadSession['status']): boolean => ['completed', 'failed', 'cancelled', 'expired'].includes(status);
const initial = (): UploadSnapshot => ({ entries: [], capabilities: null, loading: false, error: null });

/** Application-owned transfers survive the Library view being unmounted. No file or secret is persisted in the browser. */
export class UploadStore {
  private state = initial();
  private tasks = new Map<string, Task>();
  private listeners = new Set<() => void>();
  private epoch = 0;
  private initialized = false;
  private initializationError?: Error;
  private initialization: Promise<void> | null = null;
  private request: Requester;
  private hash: HashFile;
  private wait: typeof waitForUpload;
  private key: () => string;
  constructor(
    request: Requester,
    hash: HashFile = hashFile,
    wait = waitForUpload,
    key = (): string => crypto.randomUUID(),
  ) { this.request = request; this.hash = hash; this.wait = wait; this.key = key; }
  snapshot = (): UploadSnapshot => this.state;
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  private emit(patch: Partial<UploadSnapshot> = {}): void {
    this.state = { ...this.state, ...patch, entries: [...this.tasks.values()].map(task => task.entry) };
    this.listeners.forEach(listener => listener());
  }
  private update(task: Task, patch: Partial<UploadEntry>): void {
    if (this.tasks.get(task.entry.key) !== task) return;
    task.entry = { ...task.entry, ...patch }; this.emit();
  }
  private accept(task: Task, session: UploadSession): void {
    const stage = session.status === 'failed' ? 'error' : session.status === 'uploading' ? (task.file ? 'uploading' : 'needs_file') : session.status;
    this.update(task, { session, stage, receivedBytes: session.received_bytes, error: session.error?.message ?? null });
    if (terminal(session.status) || session.status === 'assembling') { delete task.file; delete task.digest; this.update(task, { hasFile: false }); }
  }
  clear(): void {
    this.epoch++;
    this.tasks.forEach(task => task.controller?.abort());
    this.tasks.clear(); this.initialization = null; this.initializationError = undefined; this.initialized = false; this.state = initial(); this.emit();
  }
  async initialize(force = false): Promise<void> {
    if (this.initialization) return this.initialization;
    if (this.initialized && !force) return;
    const epoch = this.epoch;
    this.initializationError = undefined;
    this.emit({ loading: true, error: null });
    this.initialization = (async () => {
      try {
        const [capabilities, list] = await Promise.all([
          this.request<UploadCapabilities>('/uploads/capabilities'), this.request<{ items: UploadSession[] }>('/uploads'),
        ]);
        if (epoch !== this.epoch) return;
        if (!Number.isSafeInteger(capabilities.chunk_bytes) || capabilities.chunk_bytes < 1 || capabilities.chunk_bytes > 16 * 1024 * 1024) throw new Error('服务器返回了无效的分块配置');
        for (const session of list.items) {
          if ([...this.tasks.values()].some(task => task.entry.session?.id === session.id)) continue;
          const task: Task = { entry: { key: session.id, filename: session.filename, byteSize: session.byte_size, stage: 'needs_file',
            checkedBytes: 0, receivedBytes: session.received_bytes, session, error: null, hasFile: false,
            target: { ...(session.import_item_id ? { import_item_id: session.import_item_id } : {}), ...(session.document_id ? { document_id: session.document_id } : {}), ...(session.project_id ? { project_id: session.project_id } : {}) } } };
          this.tasks.set(session.id, task); this.accept(task, session);
          if (session.status === 'assembling') this.launch(task);
        }
        this.initialized = true; this.emit({ capabilities });
      } catch (error) {
        if (epoch === this.epoch) {
          if (error instanceof Error) this.initializationError = error;
          this.emit({ error: errorMessage(error) });
        }
      }
      finally { if (epoch === this.epoch) { this.initialization = null; this.emit({ loading: false }); } }
    })();
    return this.initialization;
  }
  async start(file: File, target: UploadTarget = {}, signal?: AbortSignal): Promise<string> {
    const epoch = this.epoch;
    signal?.throwIfAborted();
    // Initialization is shared across uploads. Stop this caller immediately
    // on cancellation, leaving other callers' pending metadata reads intact.
    if (!signal) await this.initialize();
    else await new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      void this.initialize().then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
    signal?.throwIfAborted();
    if (epoch !== this.epoch) throw new Error('登录状态已变化，请重新上传');
    const capabilities = this.state.capabilities;
    if (!capabilities) throw this.initializationError ?? new Error(this.state.error ?? '暂时无法取得上传配置，请重试');
    this.validateFile(file, capabilities.max_file_bytes);
    const count = [...this.tasks.values()].filter(task => task.entry.session ? !terminal(task.entry.session.status) : ['checking','uploading'].includes(task.entry.stage)).filter(task => task.entry.stage !== 'cancelled').length;
    if (count >= capabilities.max_active_uploads) throw new Error(`最多同时保留 ${capabilities.max_active_uploads} 个上传，请先完成或取消现有任务`);
    const key = this.key();
    const task: Task = { file, entry: { key, filename: file.name, byteSize: file.size, stage: 'checking', checkedBytes: 0,
      receivedBytes: 0, session: null, error: null, hasFile: true, target: { ...target } } };
    this.tasks.set(key, task); this.emit(); this.launch(task); return key;
  }
  /** Abort pauses local transfer. Only cancel(key) requests deletion on the server. */
  async waitForResult(key: string, signal?: AbortSignal): Promise<UploadResult> {
    return new Promise((resolve, reject) => {
      const stop = () => { unsubscribe(); signal?.removeEventListener('abort', abort); };
      const abort = () => { stop(); this.pause(key); reject(signal?.reason); };
      const inspect = () => {
        const task = this.tasks.get(key);
        if (!task) { stop(); reject(new DOMException('Upload cleared', 'AbortError')); return; }
        const { stage, session, error } = task.entry;
        if (stage === 'completed' && session?.result) { stop(); resolve(session.result); return; }
        if (stage === 'paused' || stage === 'cancelled') {
          stop(); reject(new DOMException('Upload ' + stage, 'AbortError')); return;
        }
        if (['error', 'expired', 'needs_file', 'completed'].includes(stage)) {
          stop();
          reject(task.failure ?? new ApiError(409, session?.error?.code ?? 'upload_' + stage, error ?? stage));
        }
      };
      const unsubscribe = this.subscribe(inspect);
      if (signal?.aborted) { abort(); return; }
      signal?.addEventListener('abort', abort, { once: true });
      inspect();
    });
  }

  private validateFile(file: File, maximum: number): void {
    if (!file.size) throw new Error('文件为空，请选择有内容的文件');
    if (file.size > maximum) throw new Error(`文件超过当前 ${Math.round(maximum / 1024 / 1024)} MiB 上传上限`);
  }
  pause(key: string): void {
    const task = this.tasks.get(key);
    if (!task || !['checking', 'uploading'].includes(task.entry.stage)) return;
    this.update(task, { stage: 'paused', error: null }); task.controller?.abort();
  }
  /** Attach a reselected file without starting hashing or consuming another upload slot. */
  async provideFile(key: string, file: File): Promise<void> {
    const task = this.tasks.get(key);
    if (!task || task.entry.stage === 'cancelling' || (task.entry.session && terminal(task.entry.session.status))) return;
    task.controller?.abort(); await task.running;
    if (this.tasks.get(key) !== task) return;
    if (file.size !== task.entry.byteSize) throw new Error('选择的文件大小不同，请重新选择最初上传的文件');
    task.file = file; delete task.digest; delete task.digestChunkBytes;
    this.update(task, { stage: 'paused', hasFile: true, checkedBytes: 0, error: null });
  }
  async resume(key: string, file?: File): Promise<void> {
    const task = this.tasks.get(key);
    if (!task || task.entry.stage === 'cancelling' || (task.entry.session && terminal(task.entry.session.status))) return;
    if (task.entry.stage === 'checking' || task.entry.stage === 'uploading') return;
    task.controller?.abort(); await task.running;
    if (this.tasks.get(key) !== task) return;
    if (!task.entry.session) {
      const active = [...this.tasks.values()].filter(other => other !== task && (other.entry.session ? !terminal(other.entry.session.status) : ['checking', 'uploading'].includes(other.entry.stage))).length;
      if (active >= (this.state.capabilities?.max_active_uploads ?? 2)) throw new Error('上传槽位已占用，请等待当前文件保存后继续');
    }
    if (file) {
      if (file.size !== task.entry.byteSize) { this.update(task, { error: '选择的文件大小不同，请重新选择最初上传的文件' }); return; }
      task.file = file; delete task.digest; delete task.digestChunkBytes;
      this.update(task, { hasFile: true, checkedBytes: 0 });
    }
    // Claim the resumed slot before the asynchronous session refresh. Otherwise a
    // queue observer can see "paused" again and repeatedly abort this same retry.
    this.update(task, { stage: task.entry.session?.status === 'assembling' ? 'assembling' : task.file ? 'checking' : 'needs_file' });
    this.launch(task);
  }
  private createOptions(task: Task, signal: AbortSignal): RequestInit {
    return { ...jsonRequest('POST', { filename: task.entry.filename, byte_size: task.entry.byteSize, sha256: task.digest!.sha256, ...task.entry.target }),
      headers: { 'Idempotency-Key': task.entry.key }, signal };
  }
  async cancel(key: string): Promise<void> {
    const task = this.tasks.get(key);
    if (!task || task.entry.stage === 'cancelling' || task.entry.session?.status === 'completed') return;
    task.controller?.abort(); this.update(task, { stage: 'cancelling', error: null }); await task.running;
    if (this.tasks.get(key) !== task) return;
    const controller = new AbortController(); task.controller = controller;
    try {
      // Recover an uncertain creation response using its original key, then cancel the actual server session.
      let session = task.entry.session;
      if (!session && task.createAttempted) session = await withUploadRetry(() => this.request<UploadSession>('/uploads', this.createOptions(task, controller.signal)), controller.signal, this.wait);
      if (session && !['cancelled', 'expired'].includes(session.status)) session = await withUploadRetry(() => this.request<UploadSession>(`/uploads/${session!.id}`, { method: 'DELETE', signal: controller.signal }), controller.signal, this.wait);
      if (controller.signal.aborted) return;
      if (session) this.accept(task, session);
      else this.update(task, { stage: 'cancelled', hasFile: false });
      delete task.file; delete task.digest;
    } catch (error) { if (!controller.signal.aborted) this.update(task, { stage: 'error', error: errorMessage(error) }); }
  }
  dismiss(key: string): void {
    const task = this.tasks.get(key);
    if (!task || !['completed', 'cancelled', 'expired'].includes(task.entry.stage)) return;
    task.controller?.abort(); this.tasks.delete(key); this.emit();
  }
  private launch(task: Task): void {
    if (task.running) return;
    delete task.failure;
    const controller = new AbortController(); task.controller = controller;
    task.running = this.run(task, controller.signal).catch(error => {
      if (!controller.signal.aborted) {
        if (error instanceof Error) task.failure = error;
        this.update(task, { stage: 'error', error: errorMessage(error) });
      }
    }).finally(() => { if (task.controller === controller) delete task.controller; delete task.running; });
  }
  private async run(task: Task, signal: AbortSignal): Promise<void> {
    const send = <T>(path: string, options: RequestInit = {}): Promise<T> => withUploadRetry(() => this.request<T>(path, { ...options, signal }), signal, this.wait);
    let session = task.entry.session;
    this.update(task, { error: null });
    if (session) {
      session = await send<UploadSession>(`/uploads/${session.id}`); signal.throwIfAborted(); this.accept(task, session);
      if (terminal(session.status)) return;
      if (session.status === 'assembling') { await this.poll(task, signal); return; }
    }
    const file = task.file;
    if (!file) { this.update(task, { stage: 'needs_file' }); return; }
    const chunkBytes = session?.chunk_bytes ?? this.state.capabilities!.chunk_bytes;
    if (!task.digest || task.digestChunkBytes !== chunkBytes) {
      this.update(task, { stage: 'checking', checkedBytes: 0 });
      const digest = await this.hash(file, chunkBytes, checkedBytes => { if (!signal.aborted) this.update(task, { checkedBytes }); }, signal);
      signal.throwIfAborted(); task.digest = digest; task.digestChunkBytes = chunkBytes;
    }
    if (session && task.digest.sha256 !== session.sha256) {
      delete task.file; delete task.digest;
      this.update(task, { stage: 'needs_file', hasFile: false, error: '文件内容与最初上传的文件不同，请重新选择原文件；不会混合上传两个文件。' }); return;
    }
    if (!session) {
      task.createAttempted = true;
      session = await send<UploadSession>('/uploads', this.createOptions(task, signal)); signal.throwIfAborted(); this.accept(task, session);
      if (terminal(session.status)) return;
      if (session.status === 'assembling') { await this.poll(task, signal); return; }
    }
    this.update(task, { stage: 'uploading' });
    await this.transfer(task, session, file, signal);
    signal.throwIfAborted();
    session = await send<UploadSession>(`/uploads/${session.id}/complete`, jsonRequest('POST', {})); signal.throwIfAborted(); this.accept(task, session);
    if (session.status === 'assembling') await this.poll(task, signal);
  }
  private async transfer(task: Task, session: UploadSession, file: File, signal: AbortSignal): Promise<void> {
    const received = new Set(session.received_chunks);
    const missing = Array.from({ length: session.total_chunks }, (_, index) => index).filter(index => !received.has(index));
    const transfers = new AbortController();
    const combined = AbortSignal.any([signal, transfers.signal]);
    let cursor = 0;
    let failure: unknown;
    const consume = async (): Promise<void> => {
      try {
        while (cursor < missing.length) {
          combined.throwIfAborted();
          const index = missing[cursor++]!;
          const hash = task.digest?.chunks[index];
          if (!hash) throw new Error('文件校验结果不完整，请重新选择文件');
          const response = await withUploadRetry(async () => {
            try {
              return await this.request<UploadSession>(`/uploads/${session.id}/chunks/${index}`, {
                method: 'PUT', body: file.slice(index * session.chunk_bytes, (index + 1) * session.chunk_bytes),
                headers: { 'Content-Type': 'application/octet-stream', 'X-Chunk-SHA256': hash }, signal: combined,
              });
            } catch (error) {
              if (!(error instanceof ApiError) || error.status !== 409 || error.code !== 'CHUNK_BUSY') throw error;
              const current = await this.request<UploadSession>(`/uploads/${session.id}`, { signal: combined });
              if (current.received_chunks.includes(index)) return current;
              throw new UploadHttpError(new ApiError(503, 'CHUNK_BUSY', '上次分块仍在处理，请稍后继续上传'), 2000);
            }
          }, combined, this.wait);
          combined.throwIfAborted();
          received.add(index); response.received_chunks.forEach(value => received.add(value));
          const receivedBytes = [...received].reduce((sum, value) => sum + Math.min(session.chunk_bytes, file.size - value * session.chunk_bytes), 0);
          this.update(task, { receivedBytes, session: { ...response, received_chunks: [...received], received_bytes: receivedBytes } });
        }
      } catch (error) { if (failure === undefined) failure = error; transfers.abort(); }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(2, this.state.capabilities?.max_parallel_chunks ?? 2)) }, consume));
    if (failure !== undefined) throw failure;
  }
  private async poll(task: Task, signal: AbortSignal): Promise<void> {
    while (task.entry.session?.status === 'assembling') {
      await this.wait(1500, signal);
      const session = await withUploadRetry(() => this.request<UploadSession>(`/uploads/${task.entry.session!.id}`, { signal }), signal, this.wait);
      signal.throwIfAborted(); this.accept(task, session);
    }
  }
}

/** Failed server sessions require a fresh upload; local network errors may safely resume. */
export function resumable(entry: UploadEntry): boolean {
  return !entry.session || !terminal(entry.session.status);
}
