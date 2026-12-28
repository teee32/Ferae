import { feraeSetting } from '../environment.js';
import { processingContext } from './context.js';
import { PIPE_LIMIT, writeUtf16Input } from './artifacts.js';
import { measure, nativeTimings, transportDiagnostics } from './diagnostics.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID, createHash, type Hash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { HttpError } from '../errors.js';
import { PROCESSING_ENGINE, PROCESSING_PROTOCOL, workerExecutable } from './config.js';

const REQUEST_LIMIT = 32;
const FRAME_LIMIT = 1024 * 1024;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const resultPayload = (value: unknown): boolean => record(value) || Array.isArray(value);
interface Frame { kind: string; protocol_version: number; engine_version: string; request_id?: string; attempt?: number; source_fingerprint?: string; source_identity?: string; sequence?: number; payload?: unknown }
interface Active { operation: string; id: string; hash: string; attempt: number; sourceIdentity: string; sequence: number; fragment: string; digest: Hash; records: number; batches: unknown[]; resolve: (value: unknown[]) => void; reject: (reason: unknown) => void }
type Input = Uint8Array | { utf16: string };
export type PreparedInput = Uint8Array | { manifest: Uint8Array; strings?: Uint8Array; inlineRows?: boolean };
type Prepare = (directory: string, signal: AbortSignal, inline: boolean) => Promise<PreparedInput>;
type Consume<T> = (result: unknown[], directory: string, signal: AbortSignal, inlineRows: boolean) => Promise<T>;

/** One bounded request at a time. The durable queue and publication fence remain in Node. */
export class ProcessingWorker {
  private child: ChildProcessWithoutNullStreams | null = null;
  private ready: Promise<void> | null = null;
  private rejectStartup: ((reason: unknown) => void) | null = null;
  private active: Active | null = null;
  private busy = false;
  private readonly waiting = new Set<(error?: Error) => void>();
  private operations = new Set<string>();
  private transports = new Set<string>();
  private closed = false;
  private taskAbort: AbortController | null = null;
  constructor(readonly root: string, readonly executable = workerExecutable(), private readonly argumentPrefix: readonly string[] = []) {}
  private async start(): Promise<void> {
    if (this.closed) throw new HttpError(503, 'processing_worker_closed', '处理进程已关闭');
    if (this.ready) return this.ready;
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const root = await realpath(this.root);
    // Another caller may have started the same slot while resolving the root.
    if (this.ready) return this.ready;
    if (this.closed) throw new HttpError(503, 'processing_worker_closed', '处理进程已关闭');
    // Do not inherit DATABASE_URL, provider credentials, app secrets or proxy credentials.
    const env: NodeJS.ProcessEnv = {};
    for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL']) if (process.env[key]) env[key] = process.env[key];
    const child = spawn(this.executable, [...this.argumentPrefix, '--root', root], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    this.ready = new Promise<void>((resolveReady, rejectReady) => {
      this.rejectStartup = rejectReady;
      let buffer: Buffer = Buffer.alloc(0); let ready = false; let resultBytes = 0;
      const timer = setTimeout(() => fail(), 10_000); timer.unref();
      const fail = () => { clearTimeout(timer); rejectReady(new HttpError(503, 'processing_worker_unavailable', '处理进程不可用')); if (this.child === child) this.fail(); };
      child.on('error', fail);
      child.on('exit', fail);
      child.stderr.on('data', () => { /* Drain; raw tool output cannot enter application logs. */ });
      child.stdin.on('error', fail);
      child.stdout.on('data', (data: Buffer) => {
        if (this.child !== child) return;
        // An untrusted or crashed process must never throw out of an EventEmitter callback.
        try {
        buffer = buffer.length ? Buffer.concat([buffer, data]) : data;
        for (;;) {
          const end = buffer.indexOf(10);
          if (end < 0) { if (buffer.length > FRAME_LIMIT) fail(); break; }
          if (end > FRAME_LIMIT) { fail(); break; }
          let frame: Frame;
          try { const value: unknown = JSON.parse(buffer.subarray(0, end).toString('utf8')); if (!record(value) || typeof value.kind !== 'string') { fail(); break; } frame = value as unknown as Frame; } catch { fail(); break; }
          buffer = buffer.subarray(end + 1);
          if (frame.protocol_version !== PROCESSING_PROTOCOL || frame.engine_version !== PROCESSING_ENGINE) { fail(); break; }
          if (!ready) {
            if (frame.kind !== 'ready') { fail(); break; }
            const { operations, transports } = frame as unknown as Record<string, unknown>;
            if ([operations, transports].some(list => list !== undefined && (!Array.isArray(list) || list.some(value => typeof value !== 'string')))) { fail(); break; }
            this.operations = new Set(Array.isArray(operations) ? operations as string[] : []);
            this.transports = new Set(Array.isArray(transports) ? transports as string[] : []);
            ready = true; this.rejectStartup = null; clearTimeout(timer); resolveReady(); continue;
          }
          const active = this.active;
          if (!active || frame.request_id !== active.id || frame.attempt !== active.attempt || frame.source_fingerprint !== active.hash || frame.source_identity !== active.sourceIdentity) { fail(); break; }
          if (frame.kind !== 'batch' && !record(frame.payload)) { fail(); break; }
          if (frame.kind === 'error') {
            if (typeof (frame.payload as Record<string, unknown>).code !== 'string' || !/^[a-z][a-z0-9_]{0,79}$/u.test((frame.payload as { code: string }).code)) { fail(); break; }
            this.active = null; resultBytes = 0;
            const code = (frame.payload as { code?: string } | undefined)?.code;
            active.reject(new HttpError(code === 'request_cancelled' ? 499 : 422, typeof code === 'string' ? code : 'processing_failed', '文档处理未完成'));
          } else if (frame.sequence !== active.sequence) { fail(); break; }
          else if (frame.kind === 'fragment') {
            const payload = frame.payload as { text?: string; final?: boolean };
            resultBytes += end; if (typeof payload.text !== 'string' || typeof payload.final !== 'boolean' || resultBytes > 128 * 1024 * 1024) { fail(); break; }
            active.sequence++; active.fragment += payload.text;
            if (payload.final) { try { const result: unknown = JSON.parse(active.fragment); if (!resultPayload(result)) { fail(); break; } active.digest.update(active.fragment).update('\n'); active.records += Array.isArray(result) ? result.length : 1; active.batches.push(result); active.fragment = ''; } catch { fail(); break; } }
          }
          else if (frame.kind === 'progress') { const progress = frame.payload as { fraction?: number }; if (typeof progress.fraction !== 'number' || progress.fraction < 0 || progress.fraction > 1) { fail(); break; } active.sequence++; }
          else if (frame.kind === 'batch') { if (!resultPayload(frame.payload) || active.fragment) { fail(); break; } resultBytes += end; if (resultBytes > 128 * 1024 * 1024) { fail(); break; } active.sequence++; active.digest.update(JSON.stringify(frame.payload)).update('\n'); active.records += Array.isArray(frame.payload) ? frame.payload.length : 1; active.batches.push(frame.payload); }
          else if (frame.kind === 'complete') { if (!Number.isSafeInteger((frame.payload as { count?: number }).count) || (frame.payload as { count: number }).count < 0 || (frame.payload as { batch_count?: number } | undefined)?.batch_count !== active.sequence || (frame.payload as { result_count?: number }).result_count !== active.records || (frame.payload as { result_sha256?: string }).result_sha256 !== active.digest.digest('hex') || active.fragment) { fail(); break; } nativeTimings(active.operation, (frame.payload as Record<string, unknown>).timings_ns); this.active = null; resultBytes = 0; active.resolve(active.batches); }
          else { fail(); break; }
        }
        } catch { fail(); }
      });
    });
    return this.ready;
  }
  async capabilities(): Promise<string[]> {
    await this.start();
    return [...this.operations];
  }
  private fail(): void {
    const rejectStartup = this.rejectStartup; this.rejectStartup = null;
    rejectStartup?.(new HttpError(503, this.closed ? 'processing_worker_closed' : 'processing_worker_failed', this.closed ? '处理进程已关闭' : '处理进程已退出，请重试任务'));
    this.taskAbort?.abort(new HttpError(503, 'processing_worker_failed', '处理进程已退出，请重试任务'));
    const active = this.active; this.active = null;
    active?.reject(new HttpError(503, 'processing_worker_failed', '处理进程已退出，请重试任务'));
    const child = this.child; this.child = null; this.ready = null; this.operations.clear(); this.transports.clear();
    child?.kill();
  }
  close(): void {
    this.closed = true;
    const error = new HttpError(503, 'processing_worker_closed', '处理进程已关闭');
    for (const wake of this.waiting) wake(error);
    this.taskAbort?.abort(error);
    this.fail();
  }
  /** Cancel waiting requests without retaining their input until the active document finishes. */
  private async acquire(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!this.busy) { this.busy = true; return; }
    if (1 + this.waiting.size >= REQUEST_LIMIT) throw new HttpError(503, 'processing_queue_full', '处理队列已满，请稍后重试');
    await new Promise<void>((resolve, reject) => {
      const abort = () => { this.waiting.delete(wake); reject(signal!.reason); };
      const wake = (error?: Error) => {
        this.waiting.delete(wake);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error); else resolve();
      };
      this.waiting.add(wake);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }
  run(operation: string, data: Input, signal?: AbortSignal, attempt = 1): Promise<unknown[]> {
    return this.dispatch(operation, data, async result => result, signal, attempt);
  }
  runPrepared<T>(operation: string, prepare: Prepare, consume: Consume<T>, signal?: AbortSignal, attempt = 1): Promise<T> {
    return this.dispatch(operation, prepare, consume, signal, attempt);
  }
  private async dispatch<T>(operation: string, prepare: Prepare | Input, consume: Consume<T>, signal: AbortSignal | undefined, attempt: number): Promise<T> {
    if (this.closed) throw new HttpError(503, 'processing_worker_closed', '处理进程已关闭');
    const context = processingContext();
    attempt = context?.attempt ?? attempt;
    const queued = measure(operation, 'queue');
    await this.acquire(signal);
    try {
      queued?.();
      if (this.closed) throw new HttpError(503, 'processing_worker_closed', '处理进程已关闭');
      signal?.throwIfAborted();
      const started = measure(operation, 'start');
      const reused = this.ready !== null;
      await this.start();
      started?.({ reused });
      signal?.throwIfAborted();
      if (operation.endsWith('_v1') && !this.operations.has(operation)) throw new HttpError(503, 'processing_capability_unavailable', '处理进程不支持此任务协议');
      const child = this.child;
      if (!child) throw new HttpError(503, 'processing_worker_unavailable', '处理进程不可用');
      const pipe = this.transports.has('pipe_input_v1');
      const directBytes = typeof prepare === 'function' ? undefined : prepare instanceof Uint8Array ? prepare.length : prepare.utf16.length * 2;
      // Prepared consumers may create or verify artifacts in the directory.
      // A small direct request uses only the already-open worker pipes.
      let directory = '';
      const deadline = new AbortController(); this.taskAbort = deadline;
      const taskSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
      let killTimer: NodeJS.Timeout | undefined;
      let requestId = '';
      const abort = () => {
        if (killTimer || this.child !== child || !this.active || this.active.id !== requestId) return;
        try { child.stdin.write(JSON.stringify({ operation: 'cancel', request_id: requestId }) + '\n'); } catch { this.fail(); return; }
        killTimer = setTimeout(() => { if (this.child === child && this.active?.id === requestId) this.fail(); }, 2000); killTimer.unref();
      };
      let timedOut = false;
      const timeout = setTimeout(() => { timedOut = true; deadline.abort(new HttpError(504, 'processing_timeout', '处理超时，结果未发布')); abort(); }, operation === 'assemble' ? 2 * 60 * 60_000 : 120_000); timeout.unref();
      try {
        if (this.closed) deadline.abort(new HttpError(503, 'processing_worker_closed', '处理进程已关闭'));
        taskSignal.throwIfAborted();
        if (!pipe || directBytes === undefined || directBytes > PIPE_LIMIT || operation.endsWith('_artifacts_v1')) {
          const scratch = measure(operation, 'scratch');
          directory = await mkdtemp(join(this.root, '.processing-'));
          scratch?.();
          taskSignal.throwIfAborted();
        }
        const prepared = measure(operation, 'prepare');
        const value = typeof prepare === 'function' ? await prepare(directory, taskSignal, pipe) : prepare;
        taskSignal.throwIfAborted();
        const strings = 'strings' in value ? value.strings : undefined;
        if (strings && (!pipe || operation !== 'bind_structure_artifacts_v1' || strings.length > PIPE_LIMIT)) {
          throw new HttpError(422, 'processing_input_invalid', '处理输入超出传输范围');
        }
        const input = directory ? join(directory, 'input') : undefined;
        let data: Uint8Array | undefined;
        let hash: string;
        if ('utf16' in value && value.utf16.length * 2 > PIPE_LIMIT) {
          const written = measure(operation, 'utf16_file');
          hash = await writeUtf16Input(input!, value.utf16, taskSignal);
          written?.({ bytes: value.utf16.length * 2, files: 1 });
        } else {
          if ('utf16' in value) {
            const encoded = measure(operation, 'utf16');
            data = Buffer.from(value.utf16, 'utf16le');
            encoded?.({ bytes: data.length });
          } else data = 'manifest' in value ? value.manifest : value;
          if (!pipe || data.length > PIPE_LIMIT) {
            const written = measure(operation, 'input_write');
            await writeFile(input!, data, { flag: 'wx', mode: 0o600, signal: taskSignal });
            written?.({ bytes: data.length, files: 1 });
            taskSignal.throwIfAborted();
          }
          const hashed = measure(operation, 'input_hash');
          hash = createHash('sha256').update(data).digest('hex');
          hashed?.({ bytes: data.length });
          if (!pipe || data.length > PIPE_LIMIT) data = undefined;
        }
        prepared?.({ inline: data !== undefined });
        taskSignal.throwIfAborted();
        if (timedOut) throw new HttpError(504, 'processing_timeout', '处理输入准备超时，请重试任务');
        // A ready process can exit while the manifest is being written. Never
        // create an orphaned promise or send this request to a replacement child.
        if (this.child !== child || child.exitCode !== null || child.killed || child.stdin.destroyed) throw new HttpError(503, 'processing_worker_unavailable', '处理进程不可用');
        requestId = randomUUID();
        const inlineRows = 'inlineRows' in value && value.inlineRows === true &&
          operation === 'bind_structure_artifacts_v1' && this.transports.has('inline_rows_v1');
        const roundTrip = measure(operation, 'ipc');
        const promise = new Promise<unknown[]>((resolveResult, reject) => {
          this.active = { operation, id: requestId, hash, attempt, sourceIdentity: context?.sourceFingerprint ?? hash, sequence: 0, fragment: '', digest: createHash('sha256'), records: 0, batches: [], resolve: resolveResult, reject };
          taskSignal.addEventListener('abort', abort, { once: true });
          try {
            const request = { protocol_version: PROCESSING_PROTOCOL, engine_version: PROCESSING_ENGINE, request_id: requestId,
              operation, attempt, source_fingerprint: hash, source_identity: context?.sourceFingerprint ?? hash,
              input: data ? undefined : input, input_bytes: data?.length, strings_bytes: strings?.length,
              inline_rows: inlineRows || undefined,
              output_directory: data && operation.endsWith('_artifacts_v1') ? directory : undefined, diagnostics: pipe && transportDiagnostics.hasSubscribers || undefined };
            // No await between these bounded writes. Cancellation lines follow the
            // exact payload; only one request can occupy this stdin at a time.
            child.stdin.write(JSON.stringify(request) + '\n');
            if (data?.length) child.stdin.write(data);
            if (strings?.length) child.stdin.write(strings);
          } catch { this.fail(); }
        });
        const result = await promise;
        roundTrip?.({ bytes: (data?.length ?? 0) + (strings?.length ?? 0), inline: Boolean(data) });
        taskSignal.throwIfAborted();
        if (timedOut) throw new HttpError(504, 'processing_timeout', '处理超时，结果未发布');
        const verified = measure(operation, 'consume');
        const consumed = await consume(result, directory, taskSignal, inlineRows);
        verified?.();
        taskSignal.throwIfAborted();
        if (timedOut) throw new HttpError(504, 'processing_timeout', '处理超时，结果未发布');
        return consumed;
      } catch (error) { taskSignal.throwIfAborted(); throw error; } finally {
        if (this.taskAbort === deadline) this.taskAbort = null;
        clearTimeout(timeout);
        if (killTimer) clearTimeout(killTimer);
        taskSignal.removeEventListener('abort', abort);
        if (directory) {
          const cleaned = measure(operation, 'cleanup');
          await rm(directory, { recursive: true, force: true });
          cleaned?.();
        }
      }
    } finally {
      const next = this.waiting.values().next().value;
      if (next) next(); else this.busy = false;
    }
  }
}
/** CPU slots are opt-in; transient buffering is capped across all executors. */
class ProcessingPool {
  private readonly workers: ProcessingWorker[];
  private readonly loads: number[];
  constructor(root: string, slots: number) {
    this.workers = Array.from({ length: slots }, () => new ProcessingWorker(root));
    this.loads = this.workers.map(() => 0);
  }
  run(operation: string, data: Input, signal?: AbortSignal, attempt = 1): Promise<unknown[]> {
    return this.submit(worker => worker.run(operation, data, signal, attempt));
  }
  runPrepared<T>(operation: string, prepare: Prepare, consume: Consume<T>, signal?: AbortSignal, attempt = 1): Promise<T> {
    return this.submit(worker => worker.runPrepared(operation, prepare, consume, signal, attempt));
  }
  private async submit<T>(run: (worker: ProcessingWorker) => Promise<T>): Promise<T> {
    if (this.loads.reduce((sum, n) => sum + n, 0) >= REQUEST_LIMIT) throw new HttpError(503, 'processing_queue_full', '处理队列已满，请稍后重试');
    const index = this.loads.indexOf(Math.min(...this.loads)); this.loads[index]!++;
    try { return await run(this.workers[index]!); }
    finally { this.loads[index]!--; }
  }
  close(): void { for (const worker of this.workers) worker.close(); }
}
let singleton: ProcessingPool | undefined;
export function processingWorker(): ProcessingPool {
  const root = resolve(feraeSetting('PROCESSING_ROOT') ?? process.env.DATA_DIR ?? './data');
  const slots = Number(feraeSetting('PROCESSING_SLOTS') ?? 1);
  if (!Number.isInteger(slots) || slots < 1 || slots > 8) throw new Error('FERAE_PROCESSING_SLOTS or VIBE_PROCESSING_SLOTS must be an integer from 1 to 8');
  singleton ??= new ProcessingPool(root, slots); return singleton;
}
export function closeProcessingWorker(): void { singleton?.close(); singleton = undefined; }
