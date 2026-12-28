import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../auth.js';
import { HttpError } from '../errors.js';
import { getModelCapabilities, refreshModelCapabilities, setModelCapabilities } from '../credentials/model-capabilities.js';
import { activateThreadRequests, cancelThreadMessage, createThread, listThreads, queueThreadMessage, saveThreadDraft, stopThreadRequests, threadDetail, updateThread } from './threads.js';

const uuid = z.string().uuid();
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, 'invalid_request', '会话请求参数无效');
  return result.data;
}
function id(request: FastifyRequest): string { return parse(z.object({ id: uuid }), request.params).id; }
function key(request: FastifyRequest): string { return parse(z.string().trim().min(1).max(200), request.headers['idempotency-key']); }

export async function registerThreadRoutes(app: FastifyInstance): Promise<void> {
  activateThreadRequests();
  app.get('/api/v1/threads', async request => {
    const query = parse(z.object({ project_id: uuid }), request.query);
    return listThreads(requireUser(request), query.project_id);
  });
  app.post('/api/v1/threads', async (request, reply) => reply.code(201).send(await createThread(requireUser(request), request.body)));
  app.get('/api/v1/threads/:id', async request => {
    const query = parse(z.object({ before_sequence: z.coerce.number().int().positive().optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }), request.query);
    return threadDetail(requireUser(request), id(request), query.before_sequence, query.limit);
  });
  app.patch('/api/v1/threads/:id', async request => updateThread(requireUser(request), id(request), request.body));
  app.put('/api/v1/threads/:id/draft', async request => saveThreadDraft(requireUser(request), id(request), request.body));
  app.post('/api/v1/threads/:id/messages', async (request, reply) => reply.code(202).send(await queueThreadMessage(requireUser(request), id(request), request.body, key(request))));
  app.post('/api/v1/threads/:id/compact', async (request, reply) => {
    parse(z.object({}).strict(), request.body ?? {});
    return reply.code(202).send(await queueThreadMessage(requireUser(request), id(request), {}, key(request), 'compaction'));
  });
  app.post('/api/v1/threads/:id/messages/:messageId/cancel', async request => {
    const params = parse(z.object({ id: uuid, messageId: uuid }), request.params);
    return cancelThreadMessage(requireUser(request), params.id, params.messageId);
  });
  app.get('/api/v1/providers/:id/capabilities', async request => getModelCapabilities(requireUser(request), id(request)));
  app.put('/api/v1/providers/:id/capabilities', async request => setModelCapabilities(requireUser(request), id(request), request.body));
  app.post('/api/v1/providers/:id/capabilities/refresh', async request => refreshModelCapabilities(requireUser(request), id(request)));
  app.addHook('preClose', stopThreadRequests);
}
