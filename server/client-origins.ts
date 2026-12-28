import type { FastifyInstance, FastifyReply } from 'fastify';
import cors from '@fastify/cors';

/** Browser-only delegation. Keep Strict cookies and the existing passkey RP.
 * An unrelated website must use its own same-origin reverse proxy instead. */
export function clientOrigins(service: URL, rp: string, configured: string, localMode: boolean): string[] {
  const origins = new Set([service.origin]);
  for (const entry of configured.split(',')) {
    const value = entry.trim();
    if (!value) continue;
    const url = URL.canParse(value) ? new URL(value) : null;
    if (!url || url.origin !== value || url.protocol !== service.protocol ||
        (url.hostname !== rp && !url.hostname.endsWith('.' + rp)) ||
        url.hostname.includes('*') || (localMode && value !== service.origin)) {
      throw new Error('FERAE_CLIENT_ORIGINS must contain exact same-scheme origins under WEBAUTHN_RP_ID');
    }
    origins.add(value);
  }
  return [...origins];
}

export async function registerClientOrigins(app: FastifyInstance, allowed: readonly string[]) {
  if (allowed.length === 1) return;
  await app.register(cors, {
    delegator(request, done) {
      const path = request.url.split('?', 1)[0]!;
      const origin = request.headers.origin;
      if (!origin || !allowed.includes(origin) || request.headers['sec-fetch-site'] === 'cross-site' ||
          !(path === '/health' || path.startsWith('/api/v1/')) ||
          path === '/api/v1/external/call' || path === '/api/v1/external/mcp') {
        done(null, { origin: false });
        return;
      }
      done(null, {
        origin: [origin], credentials: true, maxAge: 600,
        methods: ['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS'],
        allowedHeaders: [
          'Accept','Content-Type','X-CSRF-Token','Idempotency-Key','Last-Event-ID',
          'Range','If-Range','If-None-Match','X-Chunk-SHA256','Cache-Control','Pragma',
        ],
        exposedHeaders: [
          'Content-Disposition','Content-Range','Accept-Ranges','ETag','Retry-After',
          'X-Version-Id','X-Source-SHA256',
          'X-RateLimit-Limit','X-RateLimit-Remaining','X-RateLimit-Reset',
        ],
      });
    },
  });
}

/** Fastify's hijacked streaming responses bypass its normal header flush. */
export function streamCorsHeaders(reply: FastifyReply) {
  const headers: Record<string, string> = {};
  for (const name of ['access-control-allow-origin','access-control-allow-credentials','access-control-expose-headers','vary']) {
    const value = reply.getHeader(name);
    if (value !== undefined) headers[name] = String(value);
  }
  return headers;
}
