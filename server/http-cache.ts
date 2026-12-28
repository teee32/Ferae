import type { FastifyInstance } from 'fastify';

/** CDN policy is independent of the browser's private-file revalidation cache. */
export const privateCdnHeaders = {
  'CDN-Cache-Control': 'no-store',
  'Cloudflare-CDN-Cache-Control': 'no-store',
} as const;

/** Hijacked SSE responses do not run Fastify's onSend hooks. */
export const privateStreamHeaders = {
  ...privateCdnHeaders,
  'Cache-Control': 'private, no-store, no-transform',
} as const;

function isApi(url: string): boolean {
  const path = url.split('?', 1)[0]!;
  return path === '/api' || path.startsWith('/api/');
}

export function registerPrivateCachePolicy(app: FastifyInstance): void {
  // Register before authentication/rate-limit hooks so rejected requests receive
  // the same policy. onSend also prevents an API handler opting into CDN caching.
  app.addHook('onRequest', async (request, reply) => {
    if (!isApi(request.url)) return;
    reply.headers(privateCdnHeaders).header('Cache-Control', 'private, no-store');
  });
  app.addHook('onSend', async (request, reply) => {
    if (!isApi(request.url)) return;
    const path = request.routeOptions.url;
    const privateFile = path === '/api/v1/documents/:id/file'
      && ['GET', 'HEAD'].includes(request.method)
      && [200, 206, 304].includes(reply.statusCode);
    reply.headers(privateCdnHeaders).header('Cache-Control', privateFile
      ? 'private, no-cache, no-transform'
      : 'private, no-store');
  });
}
