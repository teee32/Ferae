import type { FastifyInstance } from 'fastify';
import { requireUser } from '../auth.js';
import { path } from './contracts.js';
import { provenance } from './service.js';

export { provenanceContracts } from './contracts.js';

export async function registerProvenance(app: FastifyInstance) {
  app.get<{ Params: { projectId: string; id: string }; Querystring: { scope?: string } }>(
    '/api/v1' + path, (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return provenance(requireUser(request), request.params.projectId, request.params.id, request.query.scope);
    },
  );
}
