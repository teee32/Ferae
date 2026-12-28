import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { db, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { digest } from '../research/text.js';
import { resolvedByPlan } from '../platform/execution/schema.js';
import type { User } from '../types.js';
import type { CatalogItem, ServerPermissions } from './remote-types.js';
import type { NormalizedPackage } from './model.js';

export const enabled = () => process.env.PLUGINS_ENABLED === 'true';
export const manages = (user:User) => ['owner','admin'].includes(user.role);
export function requirePlugins(user:User, admin=false) {
  if (!enabled()) throw new HttpError(409,'plugins_disabled','实例未开启插件');
  if (admin && !manages(user)) throw new HttpError(403,'plugin_admin_required','需要工作区管理员权限');
}
export const invalid = (message:string) => new HttpError(422,'plugin_package_invalid',message);
export const conflict = () => new HttpError(409,'plugin_state_conflict','当前安装状态不支持此操作');
export const stale = () => new HttpError(409,'version_conflict','安装已变更，请刷新后重试');
export const unavailable = () => new HttpError(503,'plugin_runner_unavailable','未配置隔离执行服务，不能启用本地执行');
export const changed = () => new HttpError(409,'plugin_catalog_changed','工具目录有变动，请重新审阅');

export interface PackageFile {path:string;size:number;sha256:string}
export interface Package {
  id:string;digest:string;name:string;format:string;model:NormalizedPackage;files:PackageFile[];bytes:number;
}
export interface Installation {
  id:string; workspace_id:string; package_id:string; slug:string; state:string; version:number;
  grant_revision:number; permissions:import('../platform/plugin-grants.js').PlatformGrants & {domain?:boolean;skills?:string[];servers?:Record<string,ServerPermissions>}; catalog:CatalogItem[]; catalog_digest:string|null; prepared_digest:string|null;
  server_status:Record<string,string>; digest:string; model:NormalizedPackage; files:PackageFile[];
}
export const fileIndex = (files:ReadonlyMap<string,Buffer>) => [...files.keys()].sort().map(path => {
  const data = files.get(path)!;
  return {path,size:data.length,sha256:digest(data)};
});

// Neither the archive path nor the display name ever becomes a filesystem path.
export async function storePackage(user:User, files:ReadonlyMap<string,Buffer>, model:NormalizedPackage, connection:PoolClient | typeof db = db):Promise<Package> {
  const entries = fileIndex(files);
  const hash = digest(JSON.stringify(entries));
  const folder = join(config.dataDir,'plugins',hash);
  await mkdir(folder,{recursive:true,mode:0o700});
  for (const {path,sha256} of entries) {
    const dest = join(folder,sha256);
    try { await writeFile(dest,files.get(path)!,{flag:'wx',mode:0o400}); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || digest(await readFile(dest)) !== sha256) throw e;
    }
  }
  const pkg = (await connection.query<Package>(`INSERT INTO plugin_packages(id,workspace_id,digest,format,name,model,files,bytes,uploaded_by)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(workspace_id,digest) DO NOTHING RETURNING *`,
    [randomUUID(),user.workspace_id,hash,model.format,model.name,JSON.stringify(model),JSON.stringify(entries),
      entries.reduce((sum,f) => sum+f.size,0),user.id])).rows[0];
  if (pkg) return pkg;
  const existing = (await connection.query<Package>('SELECT * FROM plugin_packages WHERE workspace_id=$1 AND digest=$2',[user.workspace_id,hash])).rows[0];
  if (existing.format !== model.format) throw new HttpError(409,'plugin_format_conflict','此摘要已按另一格式入库');
  // V1 keyed packages by the same verified file index but did not derive a
  // program plan. Only an explicit re-import may fill in this missing field.
  // Keep existing grants, package identity, bytes and other metadata intact.
  if (model.execution && !existing.model.execution) {
    const unsupported = existing.model.unsupported.filter(issue => !resolvedByPlan(issue, model.execution));
    const updated = await connection.query<Package>(`UPDATE plugin_packages p SET model =
      jsonb_set(jsonb_set(p.model,'{execution}',$3::jsonb),'{unsupported}',$4::jsonb)
      WHERE p.workspace_id=$1 AND p.id=$2 AND NOT (p.model ? 'execution')
      AND NOT EXISTS (SELECT 1 FROM plugin_installations i WHERE i.package_id=p.id
        AND (i.permissions ? 'frontend' OR i.permissions ? 'execution'))
      RETURNING p.*`, [user.workspace_id, existing.id, JSON.stringify(model.execution), JSON.stringify(unsupported)]);
    // A concurrent preview may have completed the update after our read.
    return updated.rows[0] ?? (await connection.query<Package>(
      'SELECT * FROM plugin_packages WHERE workspace_id=$1 AND id=$2', [user.workspace_id,existing.id])).rows[0];
  }
  return existing;
}

export async function reviewFile(pkg:Pick<Package,'digest'|'files'>, path:string) {
  const entry = pkg.files.find(f => f.path === path);
  if (!entry) throw new HttpError(404,'plugin_file_not_found','未找到该文件');
  if (entry.size > 1048576) throw new HttpError(413,'plugin_file_too_large','仅能阅读 1 MiB 以内的文本');
  const data = await readFile(join(config.dataDir,'plugins',pkg.digest,entry.sha256));
  if (digest(data)!==entry.sha256) throw invalid('文件摘要校验失败');
  try {
    const text = new TextDecoder('utf-8',{fatal:true}).decode(data);
    if (!text.includes('\0')) return text;
  } catch { /* reject binary data */ }
  throw invalid('只能按纯文本审阅 UTF-8 文件');
}

export async function getPackage(user:User,id:string) {
  const pkg = (await db.query<Package>('SELECT * FROM plugin_packages WHERE id=$1 AND workspace_id=$2',[id,user.workspace_id])).rows[0];
  if (!pkg) throw new HttpError(404,'plugin_package_not_found','未找到插件包');
  return pkg;
}
export type InstallationSummary = Omit<Installation, 'files'|'model'|'digest'|'prepared_digest'> & {
  model: {
    domain?: NormalizedPackage['domain'];
    description: string;
    skills: Pick<NormalizedPackage['skills'][number], 'name'|'description'|'invocation'|'arguments'|'argument_hint'>[];
    tool_servers: {name:string;transport:string}[];
  };
};

// Lists never need file indexes, skill bodies or raw server configuration.
// Preserve the adapter's stable ordering when projecting the reviewed fields.
export async function installations(user:User) {
  return (await db.query<InstallationSummary>(`SELECT i.id,i.workspace_id,i.package_id,i.slug,i.state,i.version,
    i.grant_revision,i.permissions,i.catalog,i.catalog_digest,i.server_status,
    jsonb_build_object(
      'description',p.model->'description', 'domain',p.model->'domain',
      'skills',coalesce((SELECT jsonb_agg(jsonb_build_object('name',s->'name','description',s->'description',
        'invocation',s->'invocation','arguments',s->'arguments','argument_hint',s->'argument_hint') ORDER BY n)
        FROM jsonb_array_elements(p.model->'skills') WITH ORDINALITY AS skills(s,n)), '[]'::jsonb),
      'tool_servers',coalesce((SELECT jsonb_agg(jsonb_build_object('name',s->'name','transport',s->'transport') ORDER BY n)
        FROM jsonb_array_elements(p.model->'tool_servers') WITH ORDINALITY AS servers(s,n)
        WHERE s->>'transport'='streamable-http'), '[]'::jsonb)
    ) AS model
    FROM plugin_installations i JOIN plugin_packages p ON i.package_id=p.id AND p.workspace_id=i.workspace_id
    WHERE i.workspace_id=$1 AND i.state<>'removed' AND ($2 OR i.state='enabled')
    ORDER BY i.slug,i.id`, [user.workspace_id,manages(user)])).rows;
}

export async function installation(user:User,id:string,client?:PoolClient) {
  const row = (await (client ?? db).query<Installation>(`SELECT i.*,p.digest,p.model,p.files FROM plugin_installations i
    JOIN plugin_packages p ON i.package_id=p.id AND p.workspace_id=i.workspace_id
    WHERE i.workspace_id=$1 AND i.id=$2 AND i.state<>'removed' ${client ? 'FOR UPDATE OF i':''}`, [user.workspace_id,id])).rows[0];
  if (!row) throw new HttpError(404,'plugin_not_found','未找到插件安装');
  return row;
}
export function publicInstallation(i:InstallationSummary,admin:boolean) {
  const {id,package_id,slug,state,version,grant_revision,catalog_digest,permissions,server_status} = i;
  const skills = i.model.skills.filter(s => admin || permissions.skills?.includes(s.name))
    .map(({name,description,invocation,arguments:args,argument_hint}) => ({name,description,invocation,arguments:args,argument_hint}));
  return {id,package_id,slug,state,version,grant_revision,catalog_digest,skills,description:i.model.description,
    tools:i.catalog.filter(t => admin || (server_status[t.server]==='ok' && permissions.servers?.[t.server]?.tools.includes(t.name))),
    ...(i.model.domain && (admin || i.permissions.domain) ? {domain:i.model.domain} : {}),
    ...(i.permissions.frontend && i.permissions.domain && {frontend_enabled:true}),
    ...(admin ? {permissions,server_status} : {})};
}
