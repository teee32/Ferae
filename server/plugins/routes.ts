import { executionCapabilities, verifyExecutionGrant } from '../platform/environments.js';
import { executionGrant, frontendGrant, verifyFrontendGrant } from '../platform/plugin-grants.js';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../auth.js';
import { db, transaction } from '../db.js';
import { HttpError } from '../errors.js';
import { assertAllowedOrigin } from './mcp-transport.js';
import { replaceGrant, reviewCatalog } from './catalog.js';
import { configured, serverPermissions } from './remote-types.js';
import { abortInstallation, cancelPreparation, stopPlugins } from './inflight.js';
import { mcpSchema } from './adapter-servers.js';
import { uuid } from '../validation.js';
import { importPackage, registerMarketplace } from '../platform/marketplace/index.js';
import { inspectPackage, pluginSchema } from './adapters.js';
import { formats } from './model.js';
import { registerSecretRoutes, clearSecrets, readyServers } from './secrets.js';
import { enabled, manages, requirePlugins, invalid, conflict, unavailable, stale, changed, storePackage, getPackage, reviewFile,
  installations, installation, publicInstallation, type Installation, type InstallationSummary } from './store.js';

function authorize(request:FastifyRequest,admin=true) {
  const user = requireUser(request);
  requirePlugins(user,admin);
  return user;
}
const idOf = (request:FastifyRequest) => uuid((request.params as {id:string}).id);
export function parse<T>(schema:z.ZodType<T>,value:unknown):T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new HttpError(400,'invalid_plugin_request','请检查插件、版本、授权与所选组件');
  return parsed.data;
}
const versioned = z.object({version:z.int().positive()});
const transitionBody = versioned.extend({catalog_digest:z.string().optional()}).strict();
const activation = transitionBody.extend({
  // Absent preserves the original endpoint. Explicit null means that
  // enabling this version must not displace any active installation.
  expected_active:versioned.extend({id:z.uuid()}).strict().nullable().optional(),
});
const grant = versioned.extend({execution:executionGrant.optional(),frontend:frontendGrant.optional(),domain:z.boolean().optional(),skills:z.array(z.string()).max(256),scripts:z.boolean().optional(),
  servers:z.record(z.string(),serverPermissions).default({}),egress_hosts:z.array(z.string()).optional()}).strict();
function checkVersion(i:Installation,version:number) { if (i.version!==version) throw stale(); }

async function view(i:Installation,admin:boolean) {
  return project(i,admin,await readyServers([i]));
}
function project(i:InstallationSummary,admin:boolean,authorized:Set<string>) {
  const names = i.model.tool_servers.filter(s => s.transport==='streamable-http' &&
    (admin || i.permissions.servers?.[s.name]?.auth)).map(s => s.name);
  const ready = names.map(name => [name,authorized.has(i.id+':'+name)] as const);
  const projection = publicInstallation(i,admin);
  const tools = projection.tools.filter(tool => {
    if (admin) return true; // Managers still need to inspect and revoke old grants.
    try { return assertAllowedOrigin(tool.origin)===tool.origin; }
    catch { return false; }
  });
  return {...projection,secret_ready:Object.fromEntries(ready),tools};
}

export async function registerPluginRoutes(app:FastifyInstance) {
  await registerSecretRoutes(app);
  registerMarketplace(app);
  app.addHook('preClose',async () => stopPlugins());
  app.get('/api/v1/plugin-capabilities',async request => ({
    enabled:enabled(),protocol:1,formats,can_manage:manages(requireUser(request)),egress:false,...await executionCapabilities(),
    l0:enabled(),l1:enabled() && configured(),limits:{files:2000,bytes:67108864,depth:12,skills:16},
  }));
  app.post('/api/v1/plugin-packages',async (request,reply) => {
    const user = authorize(request);
    const format = parse(z.enum(formats).optional(),(request.query as {format?:string}).format);
    const upload = await request.file({limits:{fileSize:67108864,files:1}});
    if (!upload) throw invalid('请选择 ZIP、tar.gz 或 SKILL.md 文件');
    const data = await upload.toBuffer().catch(() => { throw new HttpError(413,'plugin_package_too_large','插件包超过上传限制'); });
    if (upload.file.truncated) throw new HttpError(413,'plugin_package_too_large','插件包超过上传限制');
    return reply.code(201).send(await importPackage(user,data,upload.filename,format));
  });
  app.post('/api/v1/plugin-packages/mcp',async (request,reply) => {
    const user = authorize(request);
    const {name,mcpServers} = parse(z.strictObject({
      name:z.string().min(1).max(64),mcpServers:z.record(z.string(),z.strictObject({
        type:z.enum(['http','streamable-http']),url:z.string().max(2048),headers:z.record(z.string(),z.string()).optional(),
      })),
    }),request.body);
    const servers = Object.fromEntries(Object.entries(mcpServers).map(([key,s])=>[key,{...s,type:'streamable-http'}]));
    const files = new Map([['plugin.json',Buffer.from(JSON.stringify({$schema:pluginSchema,name}))],
      ['mcp.json',Buffer.from(JSON.stringify({$schema:mcpSchema,mcpServers:servers}))]]);
    const model = inspectPackage(files);
    if (!model.tool_servers.length || model.unsupported.length) throw invalid('仅支持固定的 HTTPS MCP 服务');
    return reply.code(201).send(await storePackage(user,files,model));
  });
  app.get('/api/v1/plugin-packages',async request => {
    const user = authorize(request);
    return {items:(await db.query('SELECT id,digest,name,format,bytes,created_at FROM plugin_packages WHERE workspace_id=$1 ORDER BY created_at DESC',[user.workspace_id])).rows};
  });
  app.get('/api/v1/plugin-packages/:id',async request => getPackage(authorize(request),idOf(request)));
  app.get('/api/v1/plugin-packages/:id/files/*',async request => {
    const pkg = await getPackage(authorize(request),idOf(request));
    return {text:await reviewFile(pkg,(request.params as {'*':string})['*'])};
  });
  app.post('/api/v1/plugins',async (request,reply) => {
    const user = authorize(request);
    const pkg = await getPackage(user,parse(z.object({package_id:z.uuid()}).strict(),request.body).package_id);
    const id = (await db.query<{id:string}>(`INSERT INTO plugin_installations(id,workspace_id,package_id,slug)
      VALUES($1,$2,$3,$4) ON CONFLICT(workspace_id,package_id) WHERE state<>'removed'
      DO UPDATE SET package_id=EXCLUDED.package_id RETURNING id`,[randomUUID(),user.workspace_id,pkg.id,pkg.name])).rows[0].id;
    return reply.code(201).send(publicInstallation(await installation(user,id),true));
  });
  app.get('/api/v1/plugins',async request => {
    const user = authorize(request,false);
    const admin = manages(user);
    const items = await installations(user);
    const ready = await readyServers(items.filter(i => i.model.tool_servers.length));
    return {items:items.map(i => project(i,admin,ready))};
  });
  app.get('/api/v1/plugins/:id',async request => {
    const user = authorize(request,false);
    const i = await installation(user,idOf(request));
    if (!manages(user) && i.state!=='enabled') throw new HttpError(404,'plugin_not_found','未找到已启用的插件');
    return view(i,manages(user));
  });
  app.put('/api/v1/plugins/:id/grant',async request => {
    const user = authorize(request);
    const body = parse(grant,request.body);
    const i = await installation(user,idOf(request));
    checkVersion(i,body.version);
    if (body.scripts || body.egress_hosts?.length || i.model.tool_servers.some(s => s.transport==='stdio' && Object.hasOwn(body.servers ?? {},s.name))) throw unavailable();
    if (body.skills.some(name => !i.model.skills.some(s => s.name===name))) throw invalid('授权中含有未知技能');
    if (body.execution) await verifyExecutionGrant(i,body.execution);
    if (body.frontend) {
      if (!body.domain) throw invalid('授权界面需要先授权领域声明');
      await verifyFrontendGrant(i,body.frontend);
    }
    await replaceGrant(i,body.skills,body.servers,body.domain,{frontend:body.frontend,execution:body.execution});
    return view(await installation(user,i.id),true);
  });
  app.get('/api/v1/plugins/:id/tools',async request => {
    const i = await installation(authorize(request),idOf(request));
    return {items:i.catalog,catalog_digest:i.catalog_digest};
  });
  for (const path of ['prepare','prepare/cancel','refresh']) {
    app.post('/api/v1/plugins/:id/'+path,async request => {
      const user = authorize(request);
      const i = await installation(user,idOf(request));
      checkVersion(i,parse(versioned.strict(),request.body).version);
      if (path==='prepare/cancel') cancelPreparation(i.id);
      else {
        if (!Object.keys(i.permissions.servers ?? {}).length) throw unavailable();
        await reviewCatalog(i,path==='prepare');
      }
      return view(await installation(user,i.id),true);
    });
  }
  async function transition(request:FastifyRequest,state:'enabled'|'disabled'|'removed') {
    const user = authorize(request);
    const body:z.infer<typeof activation> = state==='enabled'
      ? parse(activation,request.body) : parse(transitionBody,request.body);
    const id = idOf(request);
    if (state==='enabled') {
      const i = await installation(user,id);
      checkVersion(i,body.version);
      if (!i.catalog_digest || i.catalog_digest!==body.catalog_digest) throw changed();
      if (Object.keys(i.permissions.servers ?? {}).length) {
        await reviewCatalog(i,false);
      }
    }
    const replaced:string[] = [];
    const result = await transaction(async client => {
      await client.query('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE',[user.workspace_id]);
      const i = await installation(user,id,client);
      checkVersion(i,body.version);
      if (state==='enabled') {
        if (!['ready','disabled'].includes(i.state) || !(i.permissions.execution?.tools.length || i.permissions.domain && i.model.domain || i.permissions.skills?.length || Object.values(i.permissions.servers ?? {}).some(s=>s.tools.length))) throw conflict();
        if (!i.catalog_digest || i.catalog_digest!==body.catalog_digest) throw changed();
        // Compare the installation actually being displaced, in the same
        // transaction as the switch. A mismatch rolls back both sides and
        // never triggers the post-commit revocation callbacks below.
        const previous = await client.query<{id:string;prior_version:number}>(`UPDATE plugin_installations SET state='disabled',version=version+1,grant_revision=grant_revision+1,updated_at=now()
          WHERE workspace_id=$1 AND slug=$2 AND state='enabled' RETURNING id,version - 1 AS prior_version`,[user.workspace_id,i.slug]);
        const expected = body.expected_active;
        if (expected !== undefined) {
          const [row] = previous.rows;
          if (expected === null ? !!row : !row || expected.id !== row.id || expected.version !== row.prior_version)
            throw new HttpError(409,'plugin_active_changed','当前启用的插件已变更，请重新核对版本和授权');
        }
        replaced.push(...previous.rows.map(row => row.id));
      }
      if (state==='disabled' && i.state!=='enabled') throw conflict();
      if (state==='removed') await client.query('DELETE FROM plugin_secrets WHERE installation_id=$1',[id]);
      const row = (await client.query<Installation>(`UPDATE plugin_installations SET state=$2,version=version+1,
        grant_revision=grant_revision+1,updated_at=now() WHERE id=$1 RETURNING *`,[id,state])).rows[0];
      return {...i,...row};
    });
    for (const key of [...replaced,id]) abortInstallation(key);
    if (state==='removed') clearSecrets(id);
    return view(result,true);
  }
  app.post('/api/v1/plugins/:id/enable',request => transition(request,'enabled'));
  app.post('/api/v1/plugins/:id/disable',request => transition(request,'disabled'));
  app.delete('/api/v1/plugins/:id',request => transition(request,'removed'));
}
