// Browser-safe. Both imports disappear at runtime.
import type { components as Core } from '../generated-api.js';
import type { components } from './generated.js';

type Schema = components['schemas'];
export type DomainManifest = Core['schemas']['DomainManifest'];
export type Version = Schema['Revision'];
export type Input = Pick<Version, 'artifactId' | 'id'>;
export type Revision = Version & { text: string };
export type Run = Schema['Task'];
export type Start = Omit<Schema['Start'], 'session' | 'environment' | 'budget'> & {
  budget?: Partial<Schema['Start']['budget']>;
};
export type Project = Pick<Schema['Item'], 'id'> & {
  heads: Record<string, string>;
  revisions: Version[];
  sessions: Schema['Item'][];
  tasks: Run[];
};
export interface Connection {
  api: string;
  space: string;
  session: string;
  environment?: string;
  headers?: HeadersInit;
}

export class DomainError extends Error {
  code: string;
  status: number;
  constructor(status: number, code: string, message = code) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.status = status;
  }
}

export function connect({ api, space, session, headers, environment = 'local' }: Connection) {
  const part = (id: string) => {
    if (!/^[a-f0-9-]{36}$/i.test(id)) throw new DomainError(400, 'invalid_id');
    return id;
  };
  const base = '/workspaces/' + part(space);
  async function request(path: string, body?: object, signal?: AbortSignal) {
    const fields = new Headers(headers);
    if (body) fields.set('content-type', 'application/json');
    const response = await fetch(api + path, {
      method: body ? 'POST' : 'GET', headers: fields, signal: signal ?? null, redirect: 'error',
      body: body ? JSON.stringify(body) : null,
    });
    if (!response.ok) {
      const detail = (await response.json().catch(() => ({}))).error;
      const code = typeof detail === 'string' ? detail : detail?.code ?? 'http_error';
      throw new DomainError(response.status, code, detail?.message ?? code);
    }
    return response;
  }
  async function json<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
    return (await request(path, body, signal)).json();
  }
  const task = (id: string) => base + '/tasks/' + part(id);
  const version = (id: string) => base + '/versions/' + part(id);
  async function resolve(input: Input) {
    const data = await json<Version>(version(input.id));
    if (data.artifactId !== input.artifactId) throw new DomainError(404, 'version_mismatch');
    return data;
  }
  async function read(input: Input): Promise<Revision> {
    const data = await resolve(input);
    return { ...data, text: await (await request(version(data.id) + '/content')).text() };
  }
  const save = (edit: Schema['Edit']) => json<Version>(base + '/versions', edit);
  function start(options: Start) {
    return json<Run>(base + '/tasks', { ...options, session, environment });
  }
  return {
    validateGraph: (graph: Schema['Graph']) => json<Schema['GraphAnalysis']>('/agent-graphs/validate', graph),
    catalog: () => json<Schema['Catalog']>('/catalog'),
    extensions: () => json<Schema['Extensions']>('/extensions'),
    project: async (): Promise<Project> => ({ ...await json<Omit<Project, 'id'>>(base), id: space }),
    read, save, start,
    task: (id: string, signal?: AbortSignal) => json<Run>(task(id), undefined, signal),
    async download(input: Input) {
      const data = await resolve(input);
      return (await request(version(data.id) + '/content')).arrayBuffer();
    },
    async commit(input: Input, text: string) {
      const { name, media, id } = await resolve(input);
      const saved = await save({ name, media, base: id, content: text, encoding: 'utf8' });
      return { ...saved, text };
    },
    async run(tool: string, input: Input) {
      await resolve(input);
      return start({ template: tool, goal: tool, tools: [tool], inputs: [input.id] });
    },
    cancel: (id: string) => json<Run>(task(id) + '/cancel', {}),
    // Confirm explicitly. An interrupted external program may already have run.
    resume: (id: string, retry: { confirmRetry: true }) => json<Run>(task(id) + '/resume', retry),
    review: (id: string, choice: Exclude<Run['choice'], undefined>) => json<Run>(task(id) + '/review', { choice }),
    async artifact(id: string, index = 0) {
      const run = await json<Run>(task(id));
      const output = run.steps.at(-1)?.outputs[index];
      if (!output) throw new DomainError(409, 'artifact_unavailable', run.status);
      return read(await json<Version>(version(output)));
    },
    /** Workbench event stream. Resume a dropped connection with the last observed seq. */
    async *events(id: string, after = 0, signal?: AbortSignal): AsyncGenerator<Schema['Event']> {
      if (!Number.isSafeInteger(after) || after < 0) throw new DomainError(400, 'invalid_cursor');
      const response = await request(task(id) + '/events?after=' + after, undefined, signal);
      for await (const frame of eventFrames(response)) {
        const event: Schema['Event'] = JSON.parse(frame.data);
        if (event.seq > after) {
          after = event.seq;
          yield event;
        }
      }
    },
    /** State snapshots resume from the server's current state after reconnecting. */
    async *subscribe(id: string, signal?: AbortSignal): AsyncGenerator<Run> {
      let previous: Run['status'] | undefined;
      for (;;) {
        const run = await json<Run>(task(id), undefined, signal);
        if (run.status !== previous) yield run;
        previous = run.status;
        if (run.status !== 'running' && run.status !== 'queued') return;
        await new Promise<void>(resolve => setTimeout(resolve, 150));
      }
    },
  };
}

/** Local synthetic pages only. A production host supplies its own scoped connection. */
export async function launch() {
  const response = await fetch('/dev/launch/' + location.pathname.split('/')[2], {
    method: 'POST', headers: { 'x-domain-launch': '1' },
  });
  if (!response.ok) throw new DomainError(response.status, 'launch_denied');
  return connect(await response.json());
}

export async function* eventFrames(response: Response) {
  if (!response.body) throw new DomainError(502, 'missing_stream');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      pending += value;
      const frames = pending.split(/\r?\n\r?\n/);
      pending = frames.pop()!;
      for (const frame of frames) {
        const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n');
        if (!data) continue;
        yield { type: frame.match(/^event: *(.*)$/m)?.[1] ?? 'message', data };
      }
    }
  } finally { await reader.cancel(); }
}
