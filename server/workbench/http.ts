import { workbenchEdits } from '../edits/workbench.js';
import { validateGraph } from './graph.js';
import Fastify from 'fastify';
import { z } from 'zod';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { digest, Fault } from './environment.js';
import { Engine, type Options } from './engine.js';
import { Store, type Workspace } from './store.js';
import { routes, schemas, prefix, openapi } from './contracts.js';
import { uuid } from './sdk.js';

async function* stream(space: Workspace, id: string, after: number, closed: () => boolean) {
  for (let tick = 0; !closed(); tick++) {
    try {
      space.authorize();
    } catch {
      return;
    }
    const task = space.task(id);
    for (const event of space.events(id, after)) {
      if (closed()) return;
      space.authorize();
      yield 'id: ' + event.seq + '\ndata: ' + JSON.stringify(event) + '\n\n';
      after = event.seq;
    }
    if (!['queued', 'running'].includes(task.status)) return;
    if (tick % 40 === 39) yield ': ping\n\n';
    await delay(250);
  }
}

export function createWorkbench(
  options: Options & { database: string; tokens: Record<string, string> },
) {
  const identities = new Map<string, string>();
  for (const [actor, key] of Object.entries(options.tokens)) {
    if (!/^[\w-]{1,64}$/.test(actor) || !/^\S{24,512}$/.test(key) || identities.has(digest(key)))
      throw new Error('Invalid account configuration');
    identities.set(digest(key), actor);
  }
  const store = new Store(options.database);
  const engine = new Engine(options);
  store.recover();
  const recovery = setInterval(() => store.recover(), 5000).unref();
  const app = Fastify({ logger: false, bodyLimit: 16 * 1024 * 1024 });
  app.addHook('onClose', async () => {
    clearInterval(recovery);
    await engine.close();
    store.db.close();
  });
  app.addHook('onRequest', async (_, reply) => {
    reply.headers({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    });
  });
  app.setErrorHandler((error, _, reply) => {
    const fault =
      error instanceof Fault
        ? error
        : error instanceof z.ZodError
          ? new Fault('invalid_request')
          : error instanceof Error && 'statusCode' in error && Number(error.statusCode) < 500
            ? new Fault('invalid_request', Number(error.statusCode))
            : new Fault('internal_error', 500);
    reply.code(fault.status).send({ error: fault.code });
  });
  app.get(prefix + '/openapi.json', async () => openapi());
  for (const name of Object.keys(routes) as (keyof typeof routes)[]) {
    const [method, path, out, body] = routes[name];
    app.route<{ Params: Record<string, string>; Querystring: Record<string, string> }>({
      method,
      url: prefix + path,
      async handler(req, reply) {
        const identity = identities.get(
          digest(req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1] ?? ''),
        );
        if (!identity) throw new Fault('unauthorized', 401);
        const actor: string = identity;
        for (const value of Object.values(req.params)) uuid.parse(value);
        if (body) schemas[body].parse(req.body);
        const { id, space: spaceId, to } = req.params;
        function handle() {
          switch (name) {
            case 'validateGraph':
              return validateGraph(schemas.Graph.parse(req.body).tasks, code => { throw new Fault(code); });
            case 'extensions':
              return engine.descriptors();
            case 'catalog':
              return engine.catalog();
            case 'list':
              return store.spaces(actor);
            case 'create':
              return store.create(actor, schemas.Title.parse(req.body).title);
          }
          const space = store.open(actor, spaceId);
          switch (name) {
            case 'snapshot':
              return {
                heads: space.heads(),
                sessions: space.sessions(),
                tasks: space.tasks(),
                revisions: space.history(),
              };
            case 'membership': {
              const access = schemas.Access.parse(req.body);
              engine.membership(space, access.actor, access.allow);
              return access;
            }
            case 'session':
              return space.session(schemas.Title.parse(req.body).title);
            case 'edit':
              return engine.edit(space, req.body);
            case 'version':
              return space.revision(id);
            case 'download': {
              const rev = space.revision(id);
              reply.type('application/octet-stream').headers({
                'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(rev.name),
                'Content-Security-Policy': "sandbox; default-src 'none'",
              });
              return space.read(id);
            }
            case 'diff':
              return space.diff(id, to);
            case 'restore':
              return engine.restore(space, id, schemas.Restore.parse(req.body).base);
            case 'getTask':
              return space.task(id);
            case 'start':
              return engine.submit(space, req.body);
            case 'continueTask':
              return engine.submit(space, req.body, id);
            case 'cancel':
              return engine.cancel(space, id);
            case 'resume':
              return engine.resume(space, id);
            case 'editContext':
              return workbenchEdits(space, Fault).context(id);
            case 'protect':
              return workbenchEdits(space, Fault).set(req.body);
            case 'unprotect':
              return workbenchEdits(space, Fault).remove(id);
            case 'editDiff':
              return workbenchEdits(space, Fault).diff(id);
            case 'review': {
              const { choice, groups } = schemas.Review.parse(req.body);
              return engine.review(space, id, choice, groups);
            }
            case 'events': {
              space.task(id);
              const after = z.coerce
                .number()
                .int()
                .nonnegative()
                .parse(req.headers['last-event-id'] ?? req.query.after ?? 0);
              reply.type('text/event-stream').header('X-Accel-Buffering', 'no');
              return Readable.from(stream(space, id, after, () => reply.raw.destroyed));
            }
          }
        }
        const response = await handle();
        if (out === 'sse' || out === 'bytes') return reply.send(response);
        const parsed = schemas[out].safeParse(response);
        if (!parsed.success) throw new Fault('response_contract', 500);
        return parsed.data;
      },
    });
  }
  return app;
}
