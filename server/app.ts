import { registerCapabilities } from './capabilities.js';
import { product, contractVersion } from './product.js';
import { registerClientOrigins } from './client-origins.js';
import { registerExternal } from './external/routes.js';
import { registerProvenance } from './provenance/routes.js';
import { registerMemory } from './memory/routes.js';
import { registerKnowledge } from './knowledge/routes.js';
import { registerConstraints } from './constraints/routes.js';
import { registerPlatform } from './platform/routes.js';
import { registerFrontend } from './platform/frontend.js';
import { registerReviews } from './platform/review.js';
import { registerHandoff } from './handoff/routes.js';
import { registerNativeEditor } from './native-editor/routes.js';
import { localWorkspace, type EditorWorkspace } from './native-editor/workspace.js';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { config } from './config.js';
import { db } from './db.js';
import { HttpError } from './errors.js';
import { registerAuth, requireUser, SESSION_COOKIE } from './auth.js';
import { registerLibrary } from './routes/library.js';
import { registerCredentials } from './credentials/routes.js';
import { registerWorkflows } from './research/workflows/routes.js';
import { registerScience } from './research/science/routes.js';
import { registerResearch } from './routes/research.js';
import { apiSchema } from './openapi.js';
import { schemas } from './api-schema.js';
import { documentedSchemas } from './api-descriptions.js';
import { requestLog } from './logging.js';
import { registerSystem } from './system.js';
import { acceptsLocalRequest } from './local-mode.js';
import { registerModelOrigins } from './model-origins.js';
import { registerEdits } from './edits/routes.js';
import { registerThreadRoutes } from './research/threads-routes.js';
import { registerCoverRoutes } from './research/cover-routes.js';
import { registerExecution } from './execution/routes.js';
import { registerPluginRoutes } from './plugins/routes.js';
import { registerToolRoutes } from './tools/routes.js';
import { registerWorkRoutes } from './runs/routes.js';
import type { Executor } from './runs/executor.js';
import { registerUploadRoutes } from './uploads/routes.js';
import { uploadConfig } from './uploads/config.js';
import { registerPdfRoutes } from './pdf/routes.js';
import { registerPrivateCachePolicy } from './http-cache.js';
import { foregroundActivity } from './scheduling/controller.js';
import { registerReading } from './reading/routes.js';
import { registerImportRoutes } from './imports/routes.js';

export async function createApp(options: { agentWorker?: boolean; executorWorker?: boolean; logger?: boolean; executors?: readonly Executor[]; editorWorkspace?: EditorWorkspace } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger === false ? false : { level: process.env.LOG_LEVEL ?? 'info', serializers:{req:requestLog}, redact: { paths: ['req.headers.cookie','req.headers.authorization','req.body','res.headers["set-cookie"]','api_key','bootstrap_token','invitation_token'], remove:true } },
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: !config.localMode && process.env.TRUST_PROXY ? process.env.TRUST_PROXY.split(',').map((item)=>item.trim()) : false,
    requestTimeout: 300_000,
  });
  registerPrivateCachePolicy(app);
  if (config.localMode) app.addHook('onRequest', async (request) => {
    if (!acceptsLocalRequest(config.publicOrigin, request.headers.host, request.headers.origin)) {
      throw new HttpError(403, 'LOCAL_ORIGIN_REQUIRED', '请从启动器打开的本地地址访问 Ferae');
    }
  });
  app.setErrorHandler((error,request,reply)=>{
    if(error instanceof HttpError) return reply.code(error.statusCode).send({error:{code:error.code,message:error.message}});
    const failure=error as {code?:string;statusCode?:number;validation?:unknown;name?:string};
    if(failure.validation) return reply.code(400).send({error:{code:'INVALID_REQUEST',message:'Request does not match the API schema'}});
    if(failure.code==='23505') return reply.code(409).send({error:{code:'ALREADY_EXISTS',message:'This record already exists'}});
    if(failure.code==='23503') return reply.code(409).send({error:{code:'REFERENCE_CONFLICT',message:'A referenced record changed or still has dependent records'}});
    if(failure.code==='22P02') return reply.code(400).send({error:{code:'INVALID_FIELD',message:'A request field has an invalid format'}});
    if(failure.statusCode&&failure.statusCode>=400&&failure.statusCode<500) return reply.code(failure.statusCode).send({error:{code:failure.code??'INVALID_REQUEST',message:failure.statusCode===413?'Request exceeds the configured size limit':'Invalid request'}});
    request.log.error({error_name:failure.name,error_code:failure.code,request_id:request.id},'Request failed');
    return reply.code(500).send({error:{code:'INTERNAL_ERROR',message:'The request could not be completed'}});
  });
  await registerClientOrigins(app, config.trustedOrigins);
  await app.register(cookie);
  await app.register(rateLimit, {
    max: config.requestsPerMinute,
    timeWindow: '1 minute',
    // Preserve the plugin's Retry-After header and expose the same JSON shape
    // as an application-level capacity refusal. No request content is echoed.
    errorResponseBuilder: (_request, context) => context.ban
      ? new HttpError(403, 'RATE_LIMIT_BLOCKED', 'Request temporarily blocked')
      : new HttpError(429, 'RATE_LIMITED', 'Request rate limit exceeded'),
  });
  await app.register(multipart,{limits:{fileSize:uploadConfig.legacyMaxBytes,files:1,fields:8}});
  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: product + ' API', version: contractVersion,
        description: 'Ferae HTTP API. Discover capability and permission changes with GET /api/v1/system/capabilities. ' +
          'Bind requests to the active session with X-CSRF-Token from /api/v1/auth/me. A mismatch returns 401 SESSION_CHANGED, including on reads. ' +
          'Browser writes require an exact trusted Origin. Without Origin, authenticated writes require the session token. ' +
          'Version conflicts return 409. Provider profiles contain ciphertext. Only an explicit execution grant accepts a plaintext key.',
      },
      servers: [{ url: config.publicOrigin }],
      components: { schemas: documentedSchemas(schemas), securitySchemes: {
        externalBearer: { type: 'http', scheme: 'bearer', description: 'Scoped delegated client token. Valid only at /api/v1/external/call and /api/v1/external/mcp.' },
        session: { type: 'apiKey', in: 'cookie', name: SESSION_COOKIE, description: 'HttpOnly, SameSite=Strict. Use credentials: include from a trusted same-site client. Native clients should use a cookie jar, including across upgrades.' },
      } },
      security: [{ session: [] }],
    },
    transform: ({ schema, url, route }) => ({ schema: apiSchema(schema, url, route.method), url }),
  });
  await registerAuth(app);
  app.addHook('onRequest', (request, _reply, done) => {
    if (request.user && request.routeOptions.url) foregroundActivity(request.routeOptions.url);
    done();
  });
  app.addHook('onSend',async(_request,reply)=>{
    reply.header('X-Content-Type-Options','nosniff').header('Referrer-Policy','same-origin');
    if(config.secureCookies) reply.header('Strict-Transport-Security','max-age=31536000');
  });
  app.get('/health', async(_request,reply)=>{
    try {await db.query('SELECT 1');return {status:'ok'};}
    catch {return reply.code(503).send({status:'unavailable'});}
  });
  await registerLibrary(app);
  registerNativeEditor(app, options.editorWorkspace ?? (config.localMode ? localWorkspace(join(config.dataDir, 'editor-files')) : undefined));
  await registerReading(app);
  await registerImportRoutes(app);
  await registerUploadRoutes(app);
  const runCheckpoints = new EventEmitter<{ checkpoint: [id: string] }>();
  await registerWorkRoutes(app, options.executors ?? [], id => runCheckpoints.emit('checkpoint', id), options.executorWorker ?? true);
  await registerPdfRoutes(app);
  await registerCredentials(app);
  await registerResearch(app, runCheckpoints);
  await registerScience(app);
  await registerWorkflows(app, options.executors ?? []);
  await registerHandoff(app);
  await registerProvenance(app);
  await registerKnowledge(app);
  await registerMemory(app);
  await registerConstraints(app);
  await registerExternal(app,options.executors ?? []);
  registerReviews(app);
  registerFrontend(app, options.executors ?? []);
  await registerPlatform(app, options.executors ?? [], options.agentWorker ?? false);
  await registerSystem(app);
  registerCapabilities(app, options.executors ?? []);
  await registerModelOrigins(app);
  registerEdits(app);
  await registerThreadRoutes(app);
  await registerCoverRoutes(app);
  await registerToolRoutes(app);
  await registerExecution(app);
  await registerPluginRoutes(app);
  app.get('/api/v1/openapi.json',async(request)=>{requireUser(request);return app.swagger();});
  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Route not found' } }));
  return app;
}
