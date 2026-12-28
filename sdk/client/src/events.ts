import { createParser, type EventSourceMessage } from 'eventsource-parser';
import { ApiError, apiError, jsonRequest, type Transport } from './api.js';
import type { components, operations } from './generated-api.js';

export type Job = components['schemas']['Job'];
export type Run = operations['get_runs__id']['responses'][200]['content']['application/json'];
export type ConversationInput = operations['post_conversations_stream']['requestBody']['content']['application/json'];
export type ConversationEvent =
  | { type: 'progress'; data: { stage: string } }
  | { type: 'complete'; data: components['schemas']['Conversation'] };
export type WatchOptions = { cursor?: string; signal?: AbortSignal };
export type EventFrame = { type: string; id?: string; data: unknown };

/** Parse UTF-8 and the SSE wire format independently of the API's JSON event payloads. */
export async function* eventFrames(response: Response, signal?: AbortSignal) {
  if (!response.body) throw new ApiError(502, 'missing_stream');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events: EventSourceMessage[] = [];
  const parser = createParser({
    maxBufferSize: 16 * 1024 * 1024,
    onEvent(event) { events.push(event); },
    onError(error) {
      if (error.type === 'max-buffer-size-exceeded') throw new ApiError(502, 'event_too_large');
    },
  });
  const stop = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', stop, { once: true });
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      parser.feed(decoder.decode(value, { stream: !done }));
      for (const { event, id, data } of events) {
        signal?.throwIfAborted();
        yield { type: event || 'message', ...(id !== undefined && { id }), data };
      }
      events.length = 0;
      if (done) return;
    }
  } finally {
    signal?.removeEventListener('abort', stop);
    stop();
    reader.releaseLock();
  }
}

export function streams(transport: Transport) {
  /** No implicit resubmission. Save an event cursor only after applying its snapshot. */
  async function* events(path: string, init: RequestInit & { cursor?: string } = {}): AsyncGenerator<EventFrame> {
    const { cursor, ...request } = init;
    const signal = transport.bind(request.signal);
    const headers = new Headers(request.headers);
    headers.set('Accept', 'text/event-stream');
    if (cursor) headers.set('Last-Event-ID', cursor);
    const response = await transport.request(path, { ...request, signal, headers, cache: 'no-store' });
    if (response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'text/event-stream') {
      await response.body?.cancel();
      throw new ApiError(502, 'invalid_stream');
    }
    for await (const frame of eventFrames(response, signal)) {
      signal.throwIfAborted();
      let data: unknown;
      try { data = JSON.parse(frame.data); }
      catch { throw new ApiError(502, 'invalid_event'); }
      if (frame.type === 'error') {
        const code = data && typeof data === 'object' && 'code' in data ? data.code : null;
        const expired = code === 'session_expired' || code === 'AUTH_REQUIRED' || code === 'SESSION_CHANGED';
        const error = apiError(data, expired ? 401 : code === 'access_changed' ? 403 : 503);
        if (expired) transport.expire(error);
        throw error;
      }
      yield { ...frame, data };
      if (frame.type === 'complete') return;
    }
    throw new ApiError(503, 'stream_interrupted');
  }

  async function* snapshots<T extends Job | Run>(kind: 'job' | 'run', id: string, options?: WatchOptions): AsyncGenerator<T> {
    const path = '/api/v1/' + kind + 's/' + encodeURIComponent(id) + '/events';
    for await (const { type, data, id: cursor } of events(path, options)) {
      if (type !== kind) continue;
      const snapshot = data as T;
      if (snapshot?.id !== id.toLowerCase() || !snapshot.status || (cursor && snapshot.event_cursor !== cursor)) {
        throw new ApiError(502, 'invalid_snapshot');
      }
      yield snapshot;
    }
  }

  const jobEvents = (id: string, options?: WatchOptions) => snapshots<Job>('job', id, options);
  const runEvents = (id: string, options?: WatchOptions) => snapshots<Run>('run', id, options);
  return {
    events,
    jobEvents,
    runEvents,
    /** A cancellation receipt can still be running. Check the later terminal snapshot. */
    async cancelJob(id: string, signal?: AbortSignal): Promise<Job> {
      const receipt = await transport.json<Job>(
        '/api/v1/jobs/' + encodeURIComponent(id) + '/cancel', { method: 'POST', signal },
      );
      if (receipt?.id !== id.toLowerCase() || !receipt.status) throw new ApiError(502, 'job_receipt_mismatch');
      return receipt;
    },
    /** Returns terminal failures as real jobs, and stops when a user grant is needed. */
    async waitForJob(id: string, options?: WatchOptions): Promise<Job> {
      for await (const job of jobEvents(id, options)) {
        if (['succeeded', 'failed', 'cancelled', 'waiting_authorization'].includes(job.status)) return job;
      }
      throw new ApiError(502, 'missing_job_result');
    },
    async *conversation(input: ConversationInput, options: { signal?: AbortSignal } = {}): AsyncGenerator<ConversationEvent> {
      for await (const frame of events('/api/v1/conversations/stream', { ...jsonRequest('POST', input), signal: options.signal })) {
        if (frame.type === 'progress') {
          const stage = (frame.data as { stage?: unknown } | null)?.stage;
          if (typeof stage !== 'string') throw new ApiError(502, 'invalid_event');
          yield { type: 'progress', data: { stage } };
        } else if (frame.type === 'complete') {
          const data = frame.data as components['schemas']['Conversation'];
          if (!data?.id || typeof data.answer !== 'string' || !Array.isArray(data.citations)) {
            throw new ApiError(502, 'invalid_conversation_result');
          }
          yield { type: 'complete', data };
        }
      }
    },
  };
}
