import { validTaskJson } from '../research/task-json.js';
import { HttpError } from '../errors.js';
import { db } from '../db.js';
import { canonicalJson, digest } from '../research/text.js';
import { tracked, abortInstallation } from './inflight.js';
import { assertAllowedOrigin, type McpConnection } from './mcp-transport.js';
import { supportedOutputSchema, supportedSchema } from './schema.js';
import { bindingHeaders } from './binding-headers.js';
import { resolveSecret, secretReady } from './secrets.js';
import { enabled, changed, conflict, invalid, stale, unavailable, type Installation } from './store.js';
import type { CatalogItem, ServerPermissions } from './remote-types.js';

export function endpoint(i:Installation,name:string,grant:ServerPermissions) {
  const server = i.model.tool_servers.find(s => s.name===name);
  if (!server) throw invalid('授权中包含未知服务器');
  if (server.transport!=='streamable-http') throw unavailable();
  if (!('literal' in server.url)) throw invalid('当前仅支持固定的 HTTPS 地址');
  const url = server.url.literal;
  const origin = assertAllowedOrigin(url);
  const binding = bindingHeaders(server, grant.auth?.header);
  if (!binding.ok) throw invalid(binding.reason);
  return {url, origin, headers:binding.headers};
}

// No usable secret, network address or ambient credentials in durable task input.
export async function connection(i:Installation,name:string,grant:ServerPermissions,check?:()=>Promise<void>):Promise<McpConnection> {
  const {url,headers} = endpoint(i,name,grant);
  const beforeSend = async () => {
    await check?.();
    if (!enabled() || !(await db.query(`SELECT 1 FROM plugin_installations WHERE id=$1 AND version=$2
      AND state=$3 AND grant_revision=$4`,[i.id,i.version,i.state,i.grant_revision])).rowCount) throw stale();
    if (grant.auth && !await secretReady(i,name)) throw new HttpError(409,'authorization_required','插件密钥授权已失效');
  };
  if (!grant.auth) return {url,headers,beforeSend};
  const secret = await resolveSecret(i,name);
  headers[grant.auth.header] = (grant.auth.scheme ? grant.auth.scheme+' ' : '') + secret;
  return {url,headers,secret,beforeSend};
}

function shape(servers:Record<string,ServerPermissions>) {
  return canonicalJson(Object.fromEntries(Object.entries(servers).map(([k,s])=>[k,s.auth ?? null])));
}

export async function replaceGrant(i:Installation, skills:string[], servers:Record<string,ServerPermissions>, domain=false, platform:import('../platform/plugin-grants.js').PlatformGrants={}) {
  const names = Object.keys(servers);
  if (names.length>8) throw invalid('每次安装最多启用八个远程服务器');
  if (domain && !i.model.domain) throw invalid('此插件未声明领域包');
  const permissions = {...platform,...(domain && {domain}),skills:[...new Set(skills)].sort(),servers};
  const prepare = names.length && (!i.catalog_digest || shape(servers)!==shape(i.permissions.servers ?? {}) ||
    names.some(s => i.server_status[s]!=='ok'));
  for (const [name,grant] of Object.entries(servers)) {
    endpoint(i,name,grant);
    if (grant.tools.some(tool => prepare || !i.catalog.some(t => t.server===name && t.name===tool)) ||
      grant.idempotent_tools.some(t => !grant.tools.includes(t))) throw changed();
  }
  const catalog = prepare || !names.length ? [] : i.catalog;
  const saved = await db.query(`UPDATE plugin_installations SET state=$3,permissions=$4,grant_revision=grant_revision+1,
    catalog_digest=$5,catalog=$6,server_status=$7,version=version+1,updated_at=now() WHERE id=$1 AND version=$2`,[
    i.id,i.version,prepare?'approved':'ready',JSON.stringify(permissions),prepare?null:digest(canonicalJson(catalog)),
    JSON.stringify(catalog),JSON.stringify(prepare || !names.length ? {} : i.server_status)]);
  if (!saved.rowCount) throw stale();
  abortInstallation(i.id);
}

function cleared(i:Installation) {
  const servers = Object.fromEntries(Object.entries(i.permissions.servers ?? {}).map(([name,s]) => [name,{...s,tools:[],idempotent_tools:[]}]));
  return {...i.permissions,servers};
}

export async function markDrift(i:Installation,name:string) {
  const result = await db.query(`UPDATE plugin_installations SET state='approved',permissions=$3,grant_revision=grant_revision+1,
    server_status=$4,version=version+1,updated_at=now() WHERE id=$1 AND version=$2`,
    [i.id,i.version,JSON.stringify(cleared(i)),JSON.stringify({...i.server_status,[name]:'needs_review'})]);
  if (result.rowCount) abortInstallation(i.id);
  throw changed();
}

export async function inspectServer(i:Installation,name:string,signal:AbortSignal,meter?:{egress_bytes:number;used:number},check?:()=>Promise<void>):Promise<CatalogItem[]> {
  const grant = i.permissions.servers?.[name];
  if (!grant) throw conflict();
  signal.throwIfAborted();
  const { discoverTools } = await import('./mcp.js');
  signal.throwIfAborted();
  const target = await connection(i,name,grant,check);
  const tools = await discoverTools(target,signal,meter);
  if (!tools.length || tools.length>128 || new Set(tools.map(t=>t.name)).size!==tools.length) throw invalid('目录为空、过大或包含同名工具');
  const items = tools.map(({name:tool,description,inputSchema,outputSchema}) => {
    if (!/^[a-zA-Z0-9_.-]{1,128}$/u.test(tool) || typeof description!=='string' || description.length>4096 ||
      !supportedSchema(inputSchema) || (outputSchema!==undefined && !supportedOutputSchema(outputSchema))) {
      throw invalid('工具名、描述或参数结构超出支持的安全子集');
    }
    return {server:name,origin:new URL(target.url).origin,name:tool,description,inputSchema,...(outputSchema ? {outputSchema}:{})};
  });
  if (!validTaskJson(items)) throw invalid('工具目录包含无效字符或嵌套过深');
  if (Buffer.byteLength(JSON.stringify(items))>262144) throw invalid('工具目录超过大小限制');
  return items.sort((a,b) => a.name===b.name?0:a.name<b.name?-1:1);
}

export async function verifyServer(i:Installation,name:string,signal:AbortSignal,meter?:{egress_bytes:number;used:number},check?:()=>Promise<void>) {
  const list = await inspectServer(i,name,signal,meter,check).catch(async (e:unknown) => {
    if (e instanceof HttpError && ['plugin_package_invalid','plugin_response_invalid'].includes(e.code)) await markDrift(i,name);
    throw e;
  });
  if (canonicalJson(list)!==canonicalJson(i.catalog.filter(t => t.server===name))) await markDrift(i,name);
}

export async function reviewCatalog(i:Installation,prepare:boolean) {
  const names = Object.keys(i.permissions.servers ?? {}).sort();
  if (!names.length || (prepare ? i.state!=='approved' : !['ready','enabled','disabled'].includes(i.state))) throw conflict();
  return tracked(i.id,true,AbortSignal.timeout(60000),async signal => {
    const catalog:CatalogItem[] = [];
    for (const name of names) {
      if (prepare) catalog.push(...await inspectServer(i,name,signal));
      else await verifyServer(i,name,signal);
    }
    signal.throwIfAborted();
    if (!prepare) return;
    const statuses = Object.fromEntries(names.map(n=>[n,'ok']));
    const update = await db.query(`UPDATE plugin_installations SET catalog=$3,catalog_digest=$4,server_status=$5,permissions=$6,
      state='ready',version=version+1,updated_at=now() WHERE id=$1 AND version=$2`,
      [i.id,i.version,JSON.stringify(catalog),digest(canonicalJson(catalog)),JSON.stringify(statuses),JSON.stringify(cleared(i))]);
    if (!update.rowCount) throw stale();
  });
}
