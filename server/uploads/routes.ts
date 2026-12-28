import type { FastifyInstance } from 'fastify';
import type { Readable } from 'node:stream';
import { transaction } from '../db.js';
import { receiveVersionChunk, discardDrafts } from '../runs/versions.js';
import { requireUser } from '../auth.js';
import { HttpError } from '../errors.js';
import { uploadConfig, publicUploadLimits } from './config.js';
import { createUploadWorker } from './worker.js';
import { cancelUpload, cleanupUploads, completeUpload, createUpload, listUploads, processNextUpload, receiveChunk, sha256Value, uploadDto } from './store.js';

export { uploadContracts } from './contracts.js';

export async function registerUploadRoutes(app: FastifyInstance): Promise<void> {
  const active = new Map<string, Set<AbortController>>();
  let closing = false;
  const { tick, stop } = createUploadWorker(processNextUpload, cleanupUploads,
    () => transaction(client => discardDrafts(client, 'expired')));
  let timer: ReturnType<typeof setInterval> | undefined;
  app.addHook('onReady', async () => { timer = setInterval(tick, 1000); timer.unref(); });
  app.addHook('preClose', async () => {
    closing = true; clearInterval(timer);
    const pending = stop();
    for (const controllers of active.values()) for (const controller of controllers) controller.abort();
    await pending;
  });
  app.get('/api/v1/uploads/capabilities', async request => {
    requireUser(request);
    return publicUploadLimits();
  });
  app.get('/api/v1/uploads', async request => listUploads(requireUser(request), (request.query as { include_completed?: string }).include_completed === 'true'));
  app.post('/api/v1/uploads', async (request, reply) => {
    if (closing) throw new HttpError(503, 'SERVER_STOPPING', '服务正在停止，请稍后重试');
    const key = request.headers['idempotency-key'];
    if (key !== undefined && typeof key !== 'string') throw new HttpError(400, 'INVALID_IDEMPOTENCY_KEY', '幂等键无效');
    const result = await createUpload(requireUser(request), request.body, key); reply.code(201); return result;
  });
  app.get<{ Params: { id: string } }>('/api/v1/uploads/:id', async request => uploadDto(requireUser(request), request.params.id));
  app.post<{ Params: { id: string } }>('/api/v1/uploads/:id/complete', async (request, reply) => {
    if (closing) throw new HttpError(503, 'SERVER_STOPPING', '服务正在停止，请稍后重试');
    const result = await completeUpload(requireUser(request), request.params.id);
    reply.code(result.status === 'completed' ? 200 : 202); tick(); return result;
  });
  app.delete<{ Params: { id: string } }>('/api/v1/uploads/:id', async request => {
    const result = await cancelUpload(requireUser(request), request.params.id);
    for (const controller of active.get(request.params.id) ?? []) controller.abort();
    return result;
  });
  // A scoped raw parser prevents Fastify from buffering binary chunks or lifting JSON limits.
  await app.register(async scoped => {
    scoped.addContentTypeParser('application/octet-stream', (_request, stream, done) => { done(null, stream); });
    for (const resource of ['uploads','artifact-uploads']) scoped.put<{ Params: { id: string; index: string } }>(`/api/v1/${resource}/:id/chunks/:index`, { bodyLimit: uploadConfig.chunkBytes }, async (request, reply) => {
      if (closing) throw new HttpError(503, 'SERVER_STOPPING', '服务正在停止，请稍后重试');
      if ([...active.values()].reduce((count, entries) => count + entries.size, 0) >= uploadConfig.maxWriters) {
        reply.header('Retry-After', '2'); throw new HttpError(429, 'UPLOAD_BUSY', '上传通道已满，请稍后重试');
      }
      if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/octet-stream') throw new HttpError(415, 'UPLOAD_CONTENT_TYPE', '分块必须使用 application/octet-stream');
      if (request.headers['content-encoding'] && request.headers['content-encoding'] !== 'identity') throw new HttpError(415, 'UPLOAD_ENCODING', '分块必须使用未压缩的原始字节');
      const digest = sha256Value(request.headers['x-chunk-sha256']);
      const index = /^\d+$/.test(request.params.index) ? Number(request.params.index) : NaN;
      const controller = new AbortController();
      const controllers = active.get(request.params.id) ?? new Set<AbortController>();
      controllers.add(controller); active.set(request.params.id, controllers);
      const disconnected = () => controller.abort(); request.raw.once('aborted', disconnected);
      const receive = resource==='uploads' ? receiveChunk : receiveVersionChunk;
      try { return await receive(requireUser(request), request.params.id, index, digest, request.body as Readable, controller.signal); }
      catch (error) {
        if (error instanceof HttpError && ['CHUNK_BUSY', 'UPLOAD_BUSY'].includes(error.code)) reply.header('Retry-After', '2');
        throw error;
      }
      finally {
        request.raw.off('aborted', disconnected); controllers.delete(controller);
        if (!controllers.size) active.delete(request.params.id);
      }
    });
  });
}
