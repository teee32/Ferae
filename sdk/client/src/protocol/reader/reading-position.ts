import { ApiError, errorMessage, jsonRequest } from '../../api.js';
import type { ReadingPosition } from './types.js';

export type Position = Pick<ReadingPosition, 'locator' | 'progress' | 'revision_id'>;
export type PositionChoice = 'remote' | 'local' | 'retry' | Position;
export interface PositionState {
  saving: string;
  conflict: ReadingPosition | null;
  resolving: boolean;
}
interface Operation extends Position {
  operation_id: string;
  version?: number;
  resolve_conflicts?: string[];
  resolutionGesture?: number;
}
interface Options {
  preview: boolean;
  history: boolean;
  request: (request?: RequestInit) => Promise<ReadingPosition>;
  schedule: (run: () => void, delay: number) => () => void;
}

// A UTF-16 unit needs at most three UTF-8 bytes. Stay below fetch's 64 KiB keepalive budget.
const KEEPALIVE_BODY_CHARACTERS = 16_000;
const conflictIds = (position: ReadingPosition) => (position.conflicts ?? []).map(item => item.id).sort();

/** One document, one optimistic version across all its revisions. No React or browser lifecycle ownership. */
export class PositionController {
  private readonly options: Options;
  private version = 0;
  private gesture = 0;
  private paused = false;
  private pending: Operation | null = null;
  private attempted: Operation | null = null;
  private running: Promise<boolean> | null = null;
  private cancelTimer?: () => void;
  private state: PositionState = { saving: '已保存', conflict: null, resolving: false };
  private listener: ((state: PositionState) => void) | null = null;
  private report: ((message: string) => void) | null = null;

  constructor(options: Options) { this.options = options; }

  connect(listener: (state: PositionState) => void, report: (message: string) => void) {
    this.listener = listener;
    this.report = report;
    return () => {
      this.listener = null;
      this.report = null;
      this.cancelTimer?.();
      void this.flush(true);
    };
  }

  private update(change: Partial<PositionState>) {
    this.state = { ...this.state, ...change };
    this.listener?.(this.state);
  }

  restore(position: ReadingPosition | null) {
    this.version = position?.version ?? 0;
    this.paused = !!position?.conflicts?.length;
    this.update({ conflict: this.paused ? position : null, saving: this.paused ? '进度有并发修改' : '已保存' });
  }

  get hasPending() { return !!(this.pending || this.attempted); }

  get canRetryResolution() {
    return this.paused && !!this.attempted?.resolve_conflicts;
  }

  enqueue(position: Position) {
    if (this.options.preview) return;
    this.gesture++;
    this.pending = { ...position, operation_id: crypto.randomUUID() };
    this.update({ saving: this.paused ? '进度有并发修改' : '待保存' });
    this.cancelTimer?.();
    if (!this.paused) this.cancelTimer = this.options.schedule(() => { void this.flush(); }, 700);
  }

  flush(keepalive = false): Promise<boolean> {
    if (this.options.preview) return Promise.resolve(true);
    if (this.running) return this.running;
    if (this.paused && this.state.conflict) return Promise.resolve(false);
    if (!this.hasPending && !this.paused) return Promise.resolve(true);
    this.cancelTimer?.();
    this.running = this.drain(keepalive).finally(() => { this.running = null; });
    return this.running;
  }

  private async drain(keepalive: boolean): Promise<boolean> {
    if (this.paused) return this.reloadConflict();
    this.update({ saving: '正在保存…' });
    try {
      while (this.hasPending) {
        // An ambiguous failure must replay the original version, body and ID even if
        // a later gesture replaced pending. Object identity distinguishes those writes.
        const next = this.attempted ?? this.pending!;
        next.version ??= this.version;
        this.attempted = next;
        const request = jsonRequest('PUT', {
          revision_id: next.revision_id, locator: next.locator, progress: next.progress, version: next.version,
          ...(this.options.history ? { operation_id: next.operation_id, resolve_conflicts: next.resolve_conflicts } : {}),
        });
        const saved = await this.options.request({ ...request, keepalive: keepalive || String(request.body).length < KEEPALIVE_BODY_CHARACTERS });
        this.version = saved.version;
        this.attempted = null;
        if (this.pending === next) this.pending = null;
        if (saved.conflicts?.length) {
          this.restore(saved);
          return false;
        }
      }
      this.update({ saving: '已保存', conflict: null });
      return true;
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409) {
        this.attempted = null;
        this.paused = true;
        return this.reloadConflict();
      }
      // Keep the conflict actionable after an uncertain resolution. Recheck the
      // displayed snapshot before allowing the user to retry or change the choice.
      if (this.attempted?.resolve_conflicts) this.paused = true;
      this.update({ saving: '进度保存失败' });
      this.report?.(errorMessage(reason));
      return false;
    }
  }

  private async reloadConflict(): Promise<false> {
    this.update({ saving: '进度有并发修改', conflict: null });
    try {
      const remote = await this.options.request();
      this.version = remote.version;
      this.update({ conflict: remote });
    } catch (error) {
      // The next explicit flush retries only this read, never the rejected PUT.
      this.report?.(errorMessage(error));
    }
    return false;
  }

  async resolve(choice: PositionChoice, current: Position | null): Promise<Position | 'changed' | null> {
    const observed = this.state.conflict;
    if (this.options.preview || !observed || this.state.resolving || !this.paused) return null;
    const listener = this.listener;
    const gesture = this.gesture;
    this.update({ resolving: true });
    try {
      const remote = await this.options.request();
      // A later gesture supersedes the choice while the remote snapshot is loading.
      if (this.listener !== listener || gesture !== this.gesture) return null;
      const ids = conflictIds(observed);
      this.version = remote.version;
      if (remote.version !== observed.version || JSON.stringify(conflictIds(remote)) !== JSON.stringify(ids)) {
        this.attempted = null;
        this.update({ conflict: remote });
        return 'changed';
      }
      const retry = this.canRetryResolution ? this.attempted : null;
      const chosen = choice === 'retry' ? retry
        : choice === 'remote' ? remote : choice === 'local' ? this.pending ?? current : choice;
      if (!chosen) return null;
      const position = { locator: chosen.locator, progress: Number(chosen.progress), revision_id: chosen.revision_id };
      this.paused = false;
      this.attempted = null;
      if (!this.options.history && choice === 'remote') {
        this.pending = null;
        this.update({ saving: '已采用其他窗口进度', conflict: null });
        return position;
      }
      const same = retry && retry.revision_id === position.revision_id && retry.progress === position.progress
        && JSON.stringify(retry.locator) === JSON.stringify(position.locator);
      // A toolbar retry must also drain gestures made since the original choice.
      const replay = choice === 'retry' ? retry : null;
      const keepNewer = replay && replay.resolutionGesture !== gesture;
      this.attempted = replay ?? {
        ...position, operation_id: same ? retry.operation_id : crypto.randomUUID(), version: remote.version,
        resolve_conflicts: ids, resolutionGesture: gesture,
      };
      const local = this.pending;
      if (!keepNewer) this.pending = null;
      // flush can also drain newer gestures. In that case do not jump back to the old choice.
      const saved = await this.flush();
      if (keepNewer || gesture !== this.gesture || this.listener !== listener) return null;
      if (saved) return position;
      this.pending = local;
    } catch (error) { this.report?.(errorMessage(error)); }
    finally { this.update({ resolving: false }); }
    return null;
  }
}
