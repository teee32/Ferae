import { DomainError, eventFrames } from './client.js';

export type ProjectEvents = (
  path: string, options: { cursor?: string; signal?: AbortSignal },
) => AsyncIterable<{ type: string; id?: string; data: unknown }>;

/** Dependency-free compatibility for the original Domain SDK export. */
export function legacyEvents(request: (path: string, options: RequestInit) => Promise<Response>): ProjectEvents {
  return async function* (path, { signal, cursor }) {
    const stream = await request(path, {
      signal, headers: cursor ? { 'Last-Event-ID': cursor } : {},
    });
    for await (const frame of eventFrames(stream)) {
      signal?.throwIfAborted();
      if (frame.type === 'complete') return;
      const data = JSON.parse(frame.data);
      if (frame.type === 'error') {
        const status = data.code === 'access_changed' ? 403 : path.startsWith('/agent-groups/') ? 503 : 409;
        throw new DomainError(status, data.code);
      }
      yield { type: frame.type, data };
    }
    throw new DomainError(503, 'stream_interrupted');
  };
}
