import Fastify, { type FastifyRequest } from 'fastify';
import { randomUUID, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import { z } from 'zod';
import { HttpError } from '../../server/errors.js';
import type { Connection, Version, Run } from '../client.js';
import { localExtension } from './tools.js';
import type { Environment, Package } from './package.js';

const root = '/api/v1/workspaces/:space';
const edit = z.strictObject({
  name: z.string().regex(/^[\p{L}\p{N}][\p{L}\p{N}\p{M} _.-]{0,120}$/u).refine(name => !Object.hasOwn(Object.prototype, name)),
  media: z.string().max(100).regex(/^[\w.+-]+\/[\w.+-]+$/), base: z.uuid().nullable(),
  content: z.string().max(1024 ** 2), encoding: z.enum(['utf8', 'base64']).default('utf8'),
});
const start = z.strictObject({
  session: z.uuid(), template: z.string(), tools: z.tuple([z.string()]), inputs: z.tuple([z.uuid()]),
  goal: z.string().min(1).max(8192), environment: z.literal('local'),
});
const missing = () => new HttpError(404, 'not_found', 'Unknown workspace, version or task');
const params = (request: FastifyRequest) => request.params as Record<string, string>;
const conflict = () => new HttpError(409, 'version_conflict', 'Reload the current version before saving');

function workspace() {
  return {
    id: randomUUID(), versions: new Map<string, Version>(), content: new Map<string, Buffer>(),
    heads: new Map<string, string>(), formats: new Map<string, string>(), sessions: new Map<string, string>(),
    tasks: new Map<string, { run: Run; controller: AbortController; owner: string }>(),
  };
}
type Space = ReturnType<typeof workspace>;
function version(space: Space, id: string) {
  const data = space.versions.get(id);
  if (!data) throw missing();
  return data;
}
function save(space: Space, name: string, media: string, data: Buffer, base: string | null, run?: Run) {
  if (space.formats.has(name) && space.formats.get(name) !== media) {
    throw new HttpError(400, 'invalid_media', 'Unexpected format for ' + name);
  }
  const current = space.heads.get(name) ?? null;
  if (current !== base) throw conflict();
  const revision: Version = {
    id: randomUUID(), artifactId: current ? version(space, current).artifactId : randomUUID(),
    name, media, hash: createHash('sha256').update(data).digest('hex'), size: data.length,
    created: Date.now(), parent: base, origin: run ? 'tool' : 'user',
    task: run?.id ?? null, sources: run?.inputs ?? (base ? [base] : []),
  };
  space.versions.set(revision.id, revision);
  space.content.set(revision.id, data);
  space.heads.set(name, revision.id);
  return revision;
}

type Session = {
  pkg: Package; space: Space; token: string; id: string; enabled: boolean; revoked: boolean;
  extension: ReturnType<typeof localExtension>;
};

/** In-memory subset of Workbench v1 for trusted local examples. Never mounted by Reading. */
export async function createHost(env: Environment, log: (line: string) => void = console.log, seconds = 30) {
  z.int().min(1).max(600).parse(seconds);
  const app = Fastify({ forceCloseConnections: true, bodyLimit: 2 * 1024 ** 2 });
  const localEnvironment = (s: Session) => ({
    id: 'local', connection: 'local' as const, runtime: 'workspace' as const,
    programs: s.pkg.tools.filter(name => env.programs?.has(name)),
  });
  const sessions = new Map<string, Session>();
  const spaces = new Map<string, Space>();
  const client = ts.transpileModule(await readFile(new URL('../../sdk/client/src/domain/client.ts', import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  app.setErrorHandler((error, _, reply) => {
    const e = error instanceof HttpError ? error : error instanceof z.ZodError
      ? new HttpError(400, 'invalid_request', error.issues[0].path.join('.') + ': ' + error.issues[0].message)
      : new HttpError(400, 'invalid_request', 'Check request body and size');
    log(JSON.stringify({ code: e.code, status: e.statusCode }));
    reply.code(e.statusCode).send({ error: e.code, message: e.message });
  });
  app.addHook('onRequest', async (req, reply) => {
    if (!/^127\.0\.0\.1:\d+$/.test(req.host) || (req.headers.origin && req.headers.origin !== 'http://' + req.host)) {
      throw new HttpError(403, 'origin_denied', 'Loopback requests only');
    }
    reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer')
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  });
  function authorize(request: FastifyRequest) {
    const s = [...sessions.values()].find(item => request.headers.authorization === 'Bearer ' + item.token);
    if (!s || s.revoked || (params(request).space && s.space.id !== params(request).space)) throw missing();
    return s;
  }
  function record(s: Session, run: Run) {
    log(JSON.stringify({ package: s.pkg.name, space: s.space.id, task: run.id,
      tool: run.template, inputs: run.inputs, status: run.status, reason: run.reason }));
  }
  function cancel(s: Session, id: string) {
    const item = s.space.tasks.get(id);
    if (!item || item.owner !== s.id) throw missing();
    if (item.run.status === 'running') {
      item.run.status = 'cancelled';
      item.controller.abort();
      record(s, item.run);
    }
    return item.run;
  }
  function disable(id: string) {
    const s = sessions.get(id);
    if (!s) throw missing();
    s.enabled = false;
    for (const item of s.space.tasks.values()) if (item.owner === id) cancel(s, item.run.id);
  }
  function connection(s: Session, origin: string): Connection {
    return { api: origin + '/api/v1', space: s.space.id, session: s.id, headers: { authorization: 'Bearer ' + s.token } };
  }
  app.addHook('preClose', async () => { for (const id of sessions.keys()) disable(id); });
  app.get('/sdk.js', async (_, reply) => reply.type('text/javascript').send(client));
  app.post('/dev/launch/:key', async request => {
    const s = launches.get(params(request).key);
    if (!s || s.revoked || !s.enabled || request.headers['x-domain-launch'] !== '1') throw missing();
    return connection(s, 'http://' + request.host);
  });
  const launches = new Map<string, Session>();
  app.get('/ui/:key/*', async (request, reply) => {
    const s = launches.get(params(request).key);
    const path = params(request)['*'];
    const data = s?.pkg.files.get(path);
    if (!s?.enabled || s.revoked || !data || !(path.startsWith('ui/') || path === s.pkg.domain.frontend)) throw missing();
    const types = new Map([['html','text/html'], ['css','text/css'], ['js','text/javascript'], ['mjs','text/javascript'], ['png','image/png']]);
    const mime = types.get(path.split('.').at(-1)!);
    if (!mime) throw missing();
    return reply.type(mime + (mime.startsWith('text/') ? '; charset=utf-8' : '')).send(data);
  });
  app.get('/api/v1/extensions', async request => {
    const { enabled, extension } = authorize(request);
    if (!enabled) return [];
    const { id, version, formats, tools, templates } = extension;
    return [{ id, version, formats, tools: tools.map(t => t.name), templates: templates.map(t => t.name) }];
  });
  app.get('/api/v1/catalog', async request => {
    const s = authorize(request);
    return {
      provider: null, environments: [localEnvironment(s)],
      templates: s.enabled ? s.extension.templates.map(({ name, example, tools }) => ({ name, example, tools })) : [],
      tools: s.enabled ? s.extension.tools.map(({ name, description, reads, writes, schema }) =>
        ({ name, description, reads, writes, parameters: z.toJSONSchema(schema) })) : [],
    };
  });
  app.get(root, async request => {
    const { space } = authorize(request);
    return { heads: Object.fromEntries(space.heads), revisions: [...space.versions.values()].reverse(),
      sessions: [...space.sessions].map(([id, title]) => ({ id, title })), tasks: [...space.tasks.values()].map(item => item.run) };
  });
  app.get(root + '/versions/:id', async request => version(authorize(request).space, params(request).id));
  app.get(root + '/versions/:id/content', async (request, reply) => {
    const { space } = authorize(request);
    const data = version(space, params(request).id);
    return reply.type('application/octet-stream').send(space.content.get(data.id));
  });
  app.post(root + '/versions', async request => {
    const { space, enabled } = authorize(request);
    if (!enabled) throw new HttpError(409, 'extension_unavailable', 'Domain disabled');
    const body = edit.parse(request.body);
    const data = Buffer.from(body.content, body.encoding);
    if (body.encoding === 'base64' && data.toString('base64') !== body.content) throw new HttpError(400, 'invalid_base64', 'Invalid base64');
    return save(space, body.name, body.media, data, body.base);
  });
  app.post(root + '/tasks', async request => {
    const s = authorize(request);
    const { space } = s;
    const body = start.parse(request.body);
    if (!s.enabled) throw new HttpError(409, 'extension_unavailable', 'Domain disabled: ' + s.pkg.name);
    if (body.session !== s.id) throw missing();
    const name = body.template;
    if (body.tools[0] !== name || !s.pkg.domain.tools.some(d => d.name === name)) {
      throw new HttpError(403, 'tool_denied', 'Undeclared tool');
    }
    const action = s.extension.tools.find(t => t.name === name);
    if (!action) throw new HttpError(409, 'extension_unavailable', name + ' unavailable');
    const input = version(space, body.inputs[0]);
    if (!action.reads.includes(input.name)) throw new HttpError(403, 'tool_denied', 'Wrong input');
    const run: Run = {
      ...body, id: randomUUID(), status: 'running', actor: 'developer', created: Date.now(), models: 0,
      steps: [], pins: { [input.name]: input.id }, expected: Object.fromEntries(space.heads),
      parent: null, provider: null, budget: { calls: 1, models: 0, seconds },
    };
    const controller = new AbortController();
    space.tasks.set(run.id, { run, controller, owner: s.id });
    record(s, run);
    setImmediate(async () => {
      if (controller.signal.aborted) return;
      const deadline = AbortSignal.timeout(run.budget.seconds * 1000);
      const signal = AbortSignal.any([controller.signal, deadline]);
      // A third-party handler may ignore cancellation. End the observable run
      // at its deadline and never publish a late result.
      let abort!: () => void;
      const stopped = new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
      });
      try {
        const result = await Promise.race([stopped, action.run({
          signal, inputs: [input], read: () => Buffer.from(space.content.get(input.id)!),
          capabilities: async () => localEnvironment(s),
        })]);
        signal.throwIfAborted();
        if (space.heads.get(input.name) !== run.expected[input.name]) throw conflict();
        const [output] = result.files;
        const published = save(space, output.name, output.media, Buffer.from(output.data), run.expected[output.name] ?? null, run);
        run.steps.push({ tool: name, inputs: run.inputs, outputs: [published.id], summary: result.summary,
          validation: result.validation, started: run.created, finished: Date.now(), runs: [] });
        run.status = 'succeeded';
      } catch (error) {
        if (controller.signal.aborted) return;
        run.status = 'failed';
        run.reason = deadline.aborted ? 'tool_timeout' : error instanceof HttpError ? error.code
          : error instanceof Error && ['invalid_input', 'invalid_output'].includes(error.message) ? error.message
          : 'tool_failed';
      } finally { signal.removeEventListener('abort', abort); }
      record(s, run);
    });
    return run;
  });
  app.get(root + '/tasks/:id', async request => {
    const item = authorize(request).space.tasks.get(params(request).id);
    if (!item) throw missing();
    return item.run;
  });
  app.post(root + '/tasks/:id/cancel', async request => cancel(authorize(request), params(request).id));
  return {
    app, disable,
    revoke(id: string) { disable(id); sessions.get(id)!.revoked = true; },
    register(pkg: Package, spaceId?: string) {
      const space = spaceId ? spaces.get(spaceId) : workspace();
      if (!space) throw missing();
      const extension = localExtension(pkg, env.registry);
      for (const [name, media] of Object.entries(extension.formats)) {
        const id = space.heads.get(name);
        const existing = space.formats.get(name) ?? (id && version(space, id).media);
        if (existing && existing !== media) throw new Error('Conflicting format for ' + name);
      }
      for (const [name, media] of Object.entries(extension.formats)) space.formats.set(name, media);
      if (!space.heads.has(pkg.title)) save(space, pkg.title, pkg.domain.inputs[0], Buffer.from(pkg.text), null);
      spaces.set(space.id, space);
      const s = { pkg, space, token: randomUUID(), id: randomUUID(), enabled: true, revoked: false, extension };
      const key = randomUUID();
      launches.set(key, s);
      sessions.set(s.id, s);
      space.sessions.set(s.id, pkg.name);
      return {
        connection: (origin: string) => connection(s, origin),
        url: (origin: string) => origin + '/ui/' + key + '/' + pkg.domain.frontend,
      };
    },
  };
}
