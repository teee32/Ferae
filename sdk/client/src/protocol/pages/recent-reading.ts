import { ApiError, errorMessage } from '../../api.js';

/** Frontend integration boundary; the backend branch owns the published API contract. */
export interface RecentReading {
  document_id: string;
  title: string;
  format: string;
  progress: number | null;
  last_read_at: string;
}
export interface RecentReadingSnapshot {
  items: RecentReading[] | null;
  loading: boolean;
  error: string | null;
}
type RequestRecent = (signal: AbortSignal) => Promise<unknown>;
const unavailable = '继续阅读暂不可用，请稍后重试。';

function readingItems(value: unknown): RecentReading[] {
  if (!value || typeof value !== 'object' || !('items' in value) || !Array.isArray(value.items)) {
    throw new Error('阅读记录格式不正确，请重试。');
  }
  const items: RecentReading[] = [];
  const seen = new Set<string>();
  for (const item of value.items) {
    if (!item || typeof item !== 'object' || typeof item.document_id !== 'string' || !item.document_id
      || typeof item.title !== 'string' || typeof item.format !== 'string'
      || typeof item.last_read_at !== 'string' || !Number.isFinite(Date.parse(item.last_read_at))
      || !(item.progress === null || typeof item.progress === 'number' && Number.isFinite(item.progress) && item.progress >= 0 && item.progress <= 1)) {
      throw new Error('阅读记录格式不正确，请重试。');
    }
    if (seen.has(item.document_id)) continue;
    seen.add(item.document_id);
    // Keep the server's order and current progress, including a backwards move or conflict.
    items.push({ document_id: item.document_id, title: item.title, format: item.format, progress: item.progress, last_read_at: item.last_read_at });
    if (items.length === 6) break;
  }
  return items;
}

/** One component/account lifetime, with no persistent cache or overlapping refreshes. */
export class RecentReadingResource {
  private state: RecentReadingSnapshot = { items: null, loading: true, error: null };
  private listeners = new Set<() => void>();
  private pending: { controller: AbortController; promise: Promise<void> } | null = null;
  private readonly request: RequestRecent;
  readonly accountId: string;

  constructor(accountId: string, request: RequestRecent) {
    this.accountId = accountId;
    this.request = request;
  }

  snapshot = (): RecentReadingSnapshot => this.state;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private publish(state: RecentReadingSnapshot): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }

  reload = (): Promise<void> => {
    if (this.pending) return this.pending.promise;
    const controller = new AbortController();
    this.publish({ ...this.state, loading: true, error: null });
    const promise = (async () => {
      try {
        const response = await Promise.resolve().then(() => this.request(controller.signal));
        if (controller.signal.aborted || this.pending?.controller !== controller) return;
        this.publish({ items: readingItems(response), loading: false, error: null });
      } catch (error) {
        if (controller.signal.aborted || this.pending?.controller !== controller) return;
        this.publish({ items: null, loading: false, error: error instanceof ApiError && [404, 503].includes(error.status) ? unavailable : errorMessage(error) });
      } finally {
        if (this.pending?.controller === controller) this.pending = null;
      }
    })();
    this.pending = { controller, promise };
    return promise;
  };

  cancel(): void {
    this.pending?.controller.abort();
    this.pending = null;
  }
}
