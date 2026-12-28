import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { requireUser } from '../auth.js';
import { HttpError } from '../errors.js';
import type { Executor } from '../runs/executor.js';
import { uuid } from '../validation.js';
import { authenticateExternal, createClient, listAudit, listClients, revokeClient } from './clients.js';
import { registerEditReviews } from './edits.js';
import { invokeExternal } from './operations.js';

const base = '/api/v1/projects/:id/external-clients';
const mcp = '/api/v1/external/mcp';
type Project = { Params: { id: string } };
type Client = { Params: { id: string; client: string } };

async function delegated(request: FastifyRequest, reply: FastifyReply) {
  try {
    return await authenticateExternal(request);
  } catch (error) {
    if (error instanceof HttpError && error.statusCode === 401)
      reply.header('WWW-Authenticate', 'Bearer realm="Ferae"');
    throw error;
  }
}

export async function registerExternal(app: FastifyInstance, executors: readonly Executor[]) {
  registerEditReviews(app);
  app.post<Project>(base, async (request, reply) => {
    const value = await createClient(requireUser(request), uuid(request.params.id), request.body, executors);
    return reply.code(201).send(value);
  });
  app.get<Project>(base, request => listClients(requireUser(request), uuid(request.params.id)));
  app.delete<Client>(base + '/:client', request =>
    revokeClient(requireUser(request), uuid(request.params.id), uuid(request.params.client)));
  app.get<Client & { Querystring: { before?: string } }>(base + '/:client/audit', request =>
    listAudit(requireUser(request), uuid(request.params.id), uuid(request.params.client), request.query.before));

  // The normal user-session routes never accept a client token.
  app.post('/api/v1/external/call', async (request, reply) => {
    const actor = await delegated(request, reply);
    return { result: await invokeExternal(actor, 'api', request.body, executors) };
  });
  app.post(mcp, async (request, reply) => {
    const actor = await delegated(request, reply);
    const { serveMcp } = await import('./mcp.js');
    return serveMcp(request, reply, actor, executors);
  });
  // Stateless transport has no session stream or session to delete.
  app.route({
    url: mcp, method: ['GET', 'DELETE'], schema: { hide: true },
    handler: async (_request, reply) => reply.code(405).header('Allow', 'POST').send(),
  });
}
