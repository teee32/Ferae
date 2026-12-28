import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../auth.js';
import { HttpError } from '../errors.js';
import { choice, id, nullable, obj, str, type ContractMap } from '../api-schema.js';
import { getCover } from './covers.js';

const query = z.object({ revision_id: z.string().uuid().optional() });
const status = obj({ status: choice('pending','generating','ready','unavailable','failed'), revision_id: id, rendered_revision_id: id, error: nullable(str) }, ['status','revision_id','rendered_revision_id','error']);
export const coverContracts: ContractMap = {
  'GET /documents/:id/cover': { summary: 'Read an authorized revision cover, generating it asynchronously if missing', querystring: obj({ revision_id: id }), produces: ['image/png'], response: { 200: { type:'string',format:'binary' }, 202: status } },
  'GET /documents/:id/cover/status': { summary: 'Read or start revision cover generation', querystring: obj({ revision_id: id }), response: { 200: status } },
  'POST /documents/:id/cover/retry': { summary: 'Retry a failed revision cover', querystring: obj({ revision_id: id }), response: { 200: status } },
};
export async function registerCoverRoutes(app: FastifyInstance): Promise<void> {
  const input = (params: unknown, value: unknown) => {
    const parsed = query.safeParse(value); const path = z.object({ id: z.string().uuid() }).safeParse(params);
    if (!parsed.success || !path.success) throw new HttpError(400, 'cover_request', '封面请求无效');
    return { documentId: path.data.id, revisionId: parsed.data.revision_id };
  };
  app.get('/api/v1/documents/:id/cover', async (request, reply) => {
    reply.header('Cache-Control','private, no-store');
    const value = input(request.params, request.query);
    const cover = await getCover(requireUser(request), value.documentId, value.revisionId);
    if (cover.status === 'ready' && cover.image) return reply.type('image/png').send(cover.image);
    const { image: _image, ...state } = cover; void _image;
    if (['pending','generating'].includes(cover.status)) return reply.code(202).header('Retry-After','3').send(state);
    return reply.code(404).send({ error: { code:'cover_unavailable', message: cover.error ?? '此资料使用标题封面' } });
  });
  app.get('/api/v1/documents/:id/cover/status', async (request, reply) => {
    reply.header('Cache-Control','private, no-store');
    const value = input(request.params, request.query);
    const { image: _image, ...state } = await getCover(requireUser(request), value.documentId, value.revisionId); void _image;
    return reply.header('Cache-Control','private, no-store').send(state);
  });
  app.post('/api/v1/documents/:id/cover/retry', async (request, reply) => {
    reply.header('Cache-Control','private, no-store');
    const value = input(request.params, request.query);
    const { image: _image, ...state } = await getCover(requireUser(request), value.documentId, value.revisionId, true); void _image;
    return reply.header('Cache-Control','private, no-store').send(state);
  });
}
