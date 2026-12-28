import type { FastifyInstance } from 'fastify';
import { requireUser } from '../auth.js';
import { root } from './contracts.js';
import { indexKnowledge, knowledgeHistory, proposeKnowledge, reviewKnowledge, searchKnowledge } from './service.js';

export { knowledgeContracts } from './contracts.js';

const base = '/api/v1' + root;
type Project = { Params: { projectId: string } };
type Entry = { Params: { projectId: string; entryId: string } };

export async function registerKnowledge(app: FastifyInstance) {
  app.post<Project>(base, request =>
    proposeKnowledge(requireUser(request), request.params.projectId, request.body));
  app.post<Project>(base + '/search', request =>
    searchKnowledge(requireUser(request), request.params.projectId, request.body));
  app.get<Entry>(base + '/:entryId', (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return knowledgeHistory(requireUser(request), request.params.projectId, request.params.entryId, request.query);
  });
  app.post<Entry>(base + '/:entryId/review', request =>
    reviewKnowledge(requireUser(request), request.params.projectId, request.params.entryId, request.body));
  app.post<Entry>(base + '/:entryId/index', request =>
    indexKnowledge(requireUser(request), request.params.projectId, request.params.entryId, request.body));
}
