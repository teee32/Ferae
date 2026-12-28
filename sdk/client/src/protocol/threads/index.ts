import { ApiError, jsonRequest } from '../../api.js';
import type { SessionBinding } from '../../index.js';
import type { MessageInput, PendingTurn, ResearchThread, ThreadDetail, ThreadMessage, ThreadSettings, ThreadSnapshot } from './types.js';

export type * from './types.js';

const empty = (): ThreadSnapshot => ({
  detail: null, draft: '', dirty: false, saving: false, loading: false, busy: false, closed: false,
  error: null, draftError: null, conflict: null, pending: null, enteredIds: [],
});

function uuid(value: string) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)) throw new ApiError(400, 'invalid_id');
  return value.toLowerCase();
}

// Session bindings may come from a separately bundled copy of the browser SDK.
function status(cause: unknown): number {
  return cause && typeof cause === 'object' && 'status' in cause && typeof cause.status === 'number' ? cause.status : 0;
}
const code = (cause: unknown) => cause instanceof ApiError ? cause.code : 'thread_request_failed';
type Attempt = { receipt: PendingTurn; body: string; clearAt?: number };

// Settings and drafts have independent optimistic versions.
function merge(previous: ResearchThread, incoming: ResearchThread, keepDraft = false): ResearchThread {
  const current = previous.version > incoming.version ? previous : incoming;
  const draft = keepDraft || previous.draft_version > incoming.draft_version ? previous : incoming;
  return { ...current, draft: draft.draft, draft_version: draft.draft_version };
}

/** One in-memory thread in one authenticated project. No global requester or polling loop. */
export class ThreadStore {
  readonly #session: SessionBinding;
  readonly #project: string;
  readonly #id: string;
  readonly #controller = new AbortController();
  readonly #listeners = new Set<() => void>();
  #state = empty();
  #attempt?: Attempt;
  #timer?: ReturnType<typeof setTimeout>;
  #read?: Promise<boolean>;
  #save?: Promise<boolean>;
  #edit = 0;
  #acceptedThrough = 0;

  constructor(session: SessionBinding, projectId: string, threadId: string) {
    session.signal.throwIfAborted();
    this.#session = session;
    this.#project = uuid(projectId);
    this.#id = uuid(threadId);
    session.signal.addEventListener('abort', this.close, { once: true });
  }

  snapshot = (): ThreadSnapshot => this.#state;

  subscribe = (listener: () => void): (() => void) => {
    if (!this.#state.closed) this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  #update(patch: Partial<ThreadSnapshot>) {
    if (this.#state.closed) return;
    const changed = (Object.keys(patch) as (keyof ThreadSnapshot)[]).some(key => patch[key] !== this.#state[key]);
    if (!changed) return;
    this.#state = Object.freeze({ ...this.#state, ...patch });
    this.#listeners.forEach(listener => listener());
  }

  #retire(error: string | null) {
    if (this.#state.closed) return;
    this.#session.signal.removeEventListener('abort', this.close);
    clearTimeout(this.#timer);
    this.#attempt = undefined;
    this.#controller.abort();
    this.#update({ ...empty(), closed: true, error });
    this.#listeners.clear();
  }

  /** Discard private state and pending HTTP operations. The server still owns accepted work. */
  close = () => this.#retire(null);

  async #request<T>(suffix: string, init: RequestInit = {}): Promise<T> {
    const { signal } = this.#controller;
    signal.throwIfAborted();
    try {
      const response = await this.#session.request('/api/v1/threads/' + this.#id + suffix, { ...init, signal });
      signal.throwIfAborted();
      if (!response.ok) throw new ApiError(response.status, 'thread_request_failed');
      const body: T = await response.json();
      signal.throwIfAborted();
      return body;
    } catch (cause) {
      if ([401, 403, 404].includes(status(cause))) this.#retire(code(cause));
      throw cause;
    }
  }

  #mismatch(): never {
    this.#retire('thread_scope_mismatch');
    throw new ApiError(409, 'thread_scope_mismatch');
  }

  #verify(thread: ResearchThread) {
    if (thread?.id !== this.#id || thread.project_id !== this.#project) this.#mismatch();
  }

  async #page(before?: number) {
    const suffix = before === undefined ? '' : '?before_sequence=' + before + '&limit=100';
    const page = await this.#request<ThreadDetail>(suffix);
    this.#verify(page.thread);
    let previous = 0;
    for (const message of page.messages) {
      if (message.thread_id !== this.#id || !Number.isSafeInteger(message.sequence) ||
          message.sequence <= previous || (before !== undefined && message.sequence >= before)) this.#mismatch();
      previous = message.sequence;
    }
    return page;
  }

  /** Poll once. A pending paid operation can be recognized, never resubmitted, here. */
  load(): Promise<boolean> {
    if (this.#state.closed) return Promise.resolve(false);
    return this.#read ??= this.#refresh(false).finally(() => { this.#read = undefined; });
  }

  async loadEarlier(): Promise<boolean> {
    if (this.#read) await this.#read;
    if (!this.#state.detail?.has_more) return false;
    return this.#read ??= this.#refresh(true).finally(() => { this.#read = undefined; });
  }

  async #refresh(earlier: boolean): Promise<boolean> {
    const oldest = this.#state.detail?.messages[0]?.sequence;
    if (!this.#state.detail) this.#update({ loading: true });
    try {
      const next = await this.#page();
      // Reload all displayed pages. A later response must not append earlier, unredacted bytes.
      let first = next.messages[0]?.sequence;
      while (next.has_more && oldest !== undefined && first !== undefined &&
          (first > oldest || (earlier && first === oldest))) {
        const page = await this.#page(first);
        if (!page.messages.length) throw new ApiError(502, 'invalid_thread_page');
        next.messages = [...page.messages, ...next.messages];
        next.has_more = page.has_more;
        first = page.messages[0]!.sequence;
      }
      if (this.#state.closed) return false;
      const { detail, dirty, saving, enteredIds, conflict } = this.#state;
      const last = detail?.messages.at(-1)?.sequence ?? 0;
      const entered = detail ? next.messages.filter(m => m.sequence > last).map(m => m.id) : [];
      const remote = next.thread;
      const newer = detail && remote.draft_version > detail.thread.draft_version;
      // A poll can deliver a draft from another device before our POST returns.
      // Never clear that new text using the now-current optimistic version.
      if (newer && !dirty && !saving) this.#edit++;
      const clash = dirty && !saving && newer && (!conflict || remote.draft_version > conflict.draft_version);
      if (detail) next.thread = merge(detail.thread, remote, dirty || saving);
      const pending = this.#attempt;
      const accepted = pending && next.messages.some(m => m.role === 'assistant' &&
        m.kind === pending.receipt.kind && m.request_key === pending.receipt.key);
      const cleared = accepted && pending.clearAt === this.#edit && !newer;
      const superseded = pending?.receipt.retryOf && next.messages.some(m =>
        m.id === pending.receipt.retryOf && (m.unavailable || m.stale));
      if (accepted || superseded) this.#attempt = undefined;
      this.#update({
        detail: detail && JSON.stringify(detail) === JSON.stringify(next) ? detail : next,
        loading: false, error: superseded ? 'source_unavailable' : null, enteredIds: !entered.length && !enteredIds.length ? enteredIds : entered,
        ...(clash && { conflict: remote, draftError: 'draft_conflict' }),
        ...((accepted || superseded) && { pending: null }),
        ...(cleared ? { draft: '', dirty: true } : !dirty && !saving ? { draft: next.thread.draft } : {}),
      });
      if (cleared) this.#schedule();
      return true;
    } catch (cause) {
      this.#update({ loading: false, error: code(cause) });
      return false;
    }
  }

  editDraft(draft: string): void {
    if (!this.#state.detail) return;
    this.#edit++;
    this.#update({ draft, dirty: true });
    this.#schedule();
  }

  #schedule() {
    clearTimeout(this.#timer);
    if (this.#state.closed || this.#state.conflict) return;
    this.#timer = setTimeout(() => { void this.saveDraft(); }, 650);
  }

  async saveDraft(): Promise<boolean> {
    clearTimeout(this.#timer);
    if (this.#save && !(await this.#save)) return false;
    const { detail, dirty, conflict, draft } = this.#state;
    if (!detail || conflict) return false;
    if (!dirty) return true;
    return this.#save ??= this.#writeDraft(draft, detail.thread.draft_version).finally(() => { this.#save = undefined; });
  }

  async #writeDraft(draft: string, draft_version: number): Promise<boolean> {
    this.#update({ saving: true, draftError: null });
    try {
      const updated = await this.#request<ResearchThread>('/draft', jsonRequest('PUT', { draft, draft_version }));
      this.#verify(updated);
      const { detail } = this.#state;
      if (!detail) return false;
      this.#update({ detail: { ...detail, thread: merge(detail.thread, updated) }, dirty: this.#state.draft !== draft, saving: false });
      return true;
    } catch (cause) {
      let conflict: ResearchThread | null = null;
      if (status(cause) === 409) {
        try { conflict = (await this.#page()).thread; }
        catch { /* A denied refresh already retired this store. Keep local text on network loss. */ }
      }
      this.#update({ saving: false, draftError: code(cause), conflict });
      return false;
    }
  }

  async resolveDraft(choice: 'local' | 'server'): Promise<boolean> {
    const { detail, conflict } = this.#state;
    if (!conflict || !detail) return false;
    this.#edit++;
    this.#update({ detail: { ...detail, thread: merge(detail.thread, conflict) }, conflict: null, draftError: null,
      dirty: choice === 'local', ...(choice === 'server' && { draft: conflict.draft }) });
    return choice === 'server' || this.saveDraft();
  }

  async #exclusive(action: () => Promise<boolean>): Promise<boolean> {
    if (!this.#state.detail || this.#state.busy) return false;
    this.#update({ busy: true, error: null });
    try { return await action(); }
    catch (cause) { this.#update({ error: code(cause) }); return false; }
    finally { this.#update({ busy: false }); }
  }

  async #reload() {
    if (this.#read) await this.#read;
    return this.load();
  }

  settings(settings: ThreadSettings): Promise<boolean> {
    return this.#exclusive(async () => {
      const { detail } = this.#state;
      if (this.#attempt || !detail) return false;
      const changed = await this.#request<ResearchThread>('', jsonRequest('PATCH', { ...settings, version: detail.thread.version }));
      this.#verify(changed);
      return this.#reload();
    });
  }

  cancel(messageId: string): Promise<boolean> {
    return this.#exclusive(async () => {
      if (!this.#state.detail?.messages.some(m => m.id === messageId && m.status === 'running')) return false;
      const cancelled = await this.#request<ThreadMessage>('/messages/' + uuid(messageId) + '/cancel', jsonRequest('POST'));
      if (cancelled.thread_id !== this.#id || cancelled.id !== messageId) this.#mismatch();
      return this.#reload();
    });
  }

  send(input: MessageInput): Promise<boolean> {
    return this.#start('message', input);
  }

  compact({memory}:Pick<MessageInput,'memory'> = {}): Promise<boolean> {
    return this.#start('compaction',undefined,undefined,memory);
  }

  /** A new paid operation on the last failed turn using the current thread scope. */
  retry(messageId: string, {memory}:Pick<MessageInput,'memory'> = {}): Promise<boolean> {
    const detail = this.#state.detail;
    const last = detail?.messages.at(-1);
    const user = detail?.messages.at(-2);
    if (!detail || !last || !user || last.id !== messageId || last.role !== 'assistant' || last.kind !== 'message' ||
        !['failed', 'cancelled', 'interrupted'].includes(last.status) || last.unavailable || last.stale ||
        user.role !== 'user' || user.sequence !== last.sequence - 1 || user.stale || user.unavailable || !user.content.trim())
      return Promise.resolve(false);
    const { document_ids, retrieval_mode } = detail.thread;
    return this.#start('message', { question: user.content.trim(), document_ids, retrieval_mode, memory }, messageId);
  }

  #start(kind: PendingTurn['kind'], input?: MessageInput, retryOf?: string, compactMemory?: MessageInput['memory']) {
    return this.#exclusive(async () => {
      const { detail, draft } = this.#state;
      if (!detail || this.#attempt || detail.messages.some(m => m.status === 'running')) return false;
      if ((detail.messages.at(-1)?.sequence ?? 0) < this.#acceptedThrough) {
        this.#update({ error: 'thread_refresh_required' });
        return false;
      }
      if (kind === 'message' && !input?.question.trim()) return false;
      // Serialize before the first await. Neither an edited input nor a mutable caller array can alter a replay.
      const attempt: Attempt = {
        receipt: Object.freeze({ kind, key: crypto.randomUUID(), ...(retryOf && { retryOf }) }),
        body: JSON.stringify(input ? {
          question: input.question, query_mode: input.query_mode, document_ids: input.document_ids,
          provider_id: input.provider_id, embedding_provider_id: input.embedding_provider_id, retrieval_mode: input.retrieval_mode,
          memory: input.memory,
        } : { memory: compactMemory }),
        clearAt: input && !retryOf && input.question.trim() === draft.trim() ? this.#edit : undefined,
      };
      if (input && !retryOf && !(await this.saveDraft())) return false;
      if (this.#state.closed || this.#state.conflict) return false;
      this.#attempt = attempt;
      this.#update({ pending: attempt.receipt });
      return this.#post(attempt);
    });
  }

  /** Explicit replay of an uncertain request only. Never create a new key here. */
  retryPending(): Promise<boolean> {
    return this.#exclusive(async () => this.#attempt ? this.#post(this.#attempt) : false);
  }

  async #post(attempt: Attempt) {
    const { key, kind } = attempt.receipt;
    try {
      const message = await this.#request<ThreadMessage>(kind === 'message' ? '/messages' : '/compact', {
        method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key }, body: attempt.body,
      });
      if (message.thread_id !== this.#id || message.role !== 'assistant' || message.kind !== kind ||
          message.request_key !== key || !Number.isSafeInteger(message.sequence) || message.sequence < 1)
        this.#mismatch();
      if (this.#state.closed) return false;
      // A valid 202 followed by a failed refresh must not make a previous failed turn retryable a second time.
      this.#acceptedThrough = Math.max(this.#acceptedThrough, message.sequence);
      if (this.#attempt === attempt) {
        this.#attempt = undefined;
        const clear = attempt.clearAt === this.#edit;
        this.#update({ pending: null, ...(clear && { draft: '', dirty: true }) });
        if (clear) this.#schedule();
      }
      await this.#reload();
      return !this.#state.closed;
    } catch (cause) {
      if (status(cause) >= 400 && status(cause) < 500 && status(cause) !== 408) {
        this.#attempt = undefined;
        this.#update({ pending: null });
      }
      throw cause;
    }
  }
}
