import type { FastifyInstance } from 'fastify';
import { requireUser } from '../../auth.js';
import { text, uuid } from '../../validation.js';
import { actOnGroup } from './actions.js';
import { registerAgentEvents } from './events.js';
import { createGroup } from './admission.js';
import { listGroups, readGroup } from './store.js';
import type { AgentHost } from './types.js';
import { wakeAgentWorkers } from './worker.js';

export async function registerAgentGroups(app: FastifyInstance, host: AgentHost) {
  const projectPath = '/api/v1/projects/:projectId/agent-groups';
  const groupPath = '/api/v1/agent-groups/:id';
  type ByProject = { Params: { projectId: string } };
  type ById = { Params: { id: string } };
  app.get<ByProject & { Querystring: { before?: string } }>(projectPath, async request =>
    listGroups(requireUser(request), uuid(request.params.projectId),
      request.query.before === undefined ? undefined : uuid(request.query.before)));
  app.post<ByProject>(projectPath, async (request, reply) => {
    const result = await createGroup(host, requireUser(request), uuid(request.params.projectId).toLowerCase(),
      request.body, text(request.headers['idempotency-key'], 'Idempotency-Key'));
    wakeAgentWorkers();
    return reply.code(202).send(result);
  });
  app.get<ById>(groupPath, async request => readGroup(requireUser(request), uuid(request.params.id), host));
  app.post<ById>(groupPath + '/actions', async request => {
    const result = await actOnGroup(host, requireUser(request), uuid(request.params.id), request.body);
    wakeAgentWorkers();
    return result;
  });
  registerAgentEvents(app);
}
