import { db, type PoolClient } from './db.js';
import { HttpError } from './errors.js';
import type { User } from './types.js';
import { uuid, oneOf } from './validation.js';

export interface ProjectRecord {
  id: string; workspace_id: string; owner_id: string; parent_id: string | null;
  title: string; goal: string; status: 'active' | 'archived'; visibility: 'private' | 'workspace';
  version: number; created_at: string; updated_at: string;
  member_role: 'editor' | 'viewer' | null; can_write: boolean; can_manage: boolean;
}
export interface DocumentRecord {
  id: string; workspace_id: string; owner_id: string; title: string;
  format: 'pdf' | 'epub' | 'markdown' | 'latex' | 'office' | 'csv'; status: 'active' | 'archived';
  current_revision_id: string | null; version: number; created_at: string; updated_at: string;
  can_write: boolean;
  can_reparse: boolean;
  metadata: DocumentMetadata;
}

export interface DocumentMetadata { authors: string[]; year: number | null; tags: string[] }
export interface DocumentFilters {
  project_id?: string;
  include_archived?: boolean;
  q?: string;
  author?: string;
  tag?: string;
  year_from?: string | number;
  year_to?: string | number;
  format?: string;
  status?: string;
}

// Workspace administrators manage accounts; this predicate deliberately gives
// them no implicit access to a member's private projects or standalone files.
export function projectReadSql(alias: string, userParameter = '$1', lockMembership = false): string {
  return `(${alias}.owner_id=${userParameter} OR ${alias}.visibility='workspace' OR EXISTS(SELECT 1 FROM project_members pm WHERE pm.project_id=${alias}.id AND pm.user_id=${userParameter}${lockMembership ? ' FOR SHARE' : ''}))`;
}

export function requireManager(user: User): void {
  if (!['owner', 'admin'].includes(user.role)) throw new HttpError(403, 'MANAGER_REQUIRED', 'Workspace administrator permission is required');
}

export async function getProject(user: User, id: string, write = false, client: PoolClient | typeof db = db): Promise<ProjectRecord> {
  uuid(id);
  const { rows } = await client.query(`SELECT p.*, (SELECT role FROM project_members WHERE project_id=p.id AND user_id=$1) AS member_role FROM projects p WHERE p.id=$2 AND p.workspace_id=$3 AND ${projectReadSql('p')}`, [user.id, id, user.workspace_id]);
  if (!rows[0]) throw new HttpError(404, 'PROJECT_NOT_FOUND', 'Project not found');
  const project = rows[0] as ProjectRecord;
  project.can_manage = project.owner_id === user.id || (project.visibility === 'workspace' && ['owner', 'admin'].includes(user.role));
  project.can_write = user.role !== 'viewer' && (project.can_manage || project.member_role === 'editor');
  if (write && !project.can_write) throw new HttpError(403, 'PROJECT_READ_ONLY', 'This project is read-only for your account');
  return project;
}

export async function requireProjectManager(user: User, id: string, client?: PoolClient): Promise<ProjectRecord> {
  const project = await getProject(user, id, true, client);
  if (!project.can_manage) throw new HttpError(403, 'PROJECT_MANAGER_REQUIRED', 'Only a project manager can change membership or sharing');
  return project;
}

/** The caller must also constrain d.workspace_id to the current workspace. */
export function documentReadSql(userId: string): string {
  return `(d.owner_id=${userId} OR EXISTS (
    SELECT 1 FROM project_documents pd JOIN projects p ON p.id=pd.project_id
    WHERE pd.document_id=d.id AND p.workspace_id=d.workspace_id AND ${projectReadSql('p', userId)}
  ))`;
}

export async function getDocument(user: User, id: string, write = false, client: PoolClient | typeof db = db): Promise<DocumentRecord> {
  uuid(id);
  const { rows } = await client.query(`SELECT d.*, ${documentPublishSql('$1', '$4')} AS can_reparse FROM documents d WHERE d.id=$2 AND d.workspace_id=$3 AND ${documentReadSql('$1')}`, [user.id, id, user.workspace_id, user.role]);
  if (!rows[0]) throw new HttpError(404, 'DOCUMENT_NOT_FOUND', 'Document not found');
  const document = rows[0] as DocumentRecord;
  document.can_write = user.role !== 'viewer' && document.owner_id === user.id;
  if (write && !document.can_write) throw new HttpError(403, 'DOCUMENT_READ_ONLY', 'Only the document owner can change, delete, or share this document');
  return document;
}

// The caller must also check the current workspace. Mirrors getProject(..., true).
export function projectWriteSql(alias: string, userId: string, role: string): string {
  return `(${role}::text <> 'viewer' AND (${alias}.owner_id=${userId}
    OR (${alias}.visibility='workspace' AND ${role} IN ('owner','admin'))
    OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id=${alias}.id AND pm.user_id=${userId} AND pm.role='editor')))`;
}

/** Shared parsing/analysis needs edit access through the document or one of its projects. */
export function documentPublishSql(userId: string, role: string): string {
  return `((${role}::text <> 'viewer' AND d.owner_id=${userId}) OR EXISTS (
    SELECT 1 FROM project_documents pd JOIN projects p ON p.id=pd.project_id
    WHERE pd.document_id=d.id AND p.workspace_id=d.workspace_id AND ${projectWriteSql('p', userId, role)}
  ))`;
}

export async function visibleDocumentIds(user: User, projectId?: string, includeArchived = false): Promise<string[]> {
  if (projectId) {
    await getProject(user, projectId);
    const { rows } = await db.query(`WITH RECURSIVE scope AS (
      SELECT p.id FROM projects p WHERE p.id=$3 AND p.workspace_id=$2 AND ($4 OR p.status='active') AND ${projectReadSql('p')}
      UNION
      SELECT child.id FROM projects child JOIN scope ON child.parent_id=scope.id WHERE child.workspace_id=$2 AND ($4 OR child.status='active') AND ${projectReadSql('child')}
    ) SELECT DISTINCT d.id FROM documents d JOIN project_documents pd ON pd.document_id=d.id JOIN scope ON scope.id=pd.project_id WHERE d.workspace_id=$2 AND ($4 OR d.status='active')`, [user.id, user.workspace_id, projectId, includeArchived]);
    return rows.map((row) => row.id as string);
  }
  const { rows } = await db.query(`WITH RECURSIVE archived_tree AS (
    SELECT id FROM projects WHERE workspace_id=$2 AND status='archived'
    UNION SELECT p.id FROM projects p JOIN archived_tree a ON p.parent_id=a.id
  ), readable_projects AS (
    SELECT p.id FROM projects p WHERE p.workspace_id=$2 AND ${projectReadSql('p')} AND ($3 OR p.id NOT IN(SELECT id FROM archived_tree))
  ) SELECT d.id FROM documents d WHERE d.workspace_id=$2 AND ($3 OR d.status='active') AND (
    EXISTS(SELECT 1 FROM project_documents pd JOIN readable_projects p ON p.id=pd.project_id WHERE pd.document_id=d.id)
    OR (d.owner_id=$1 AND ($3 OR NOT EXISTS(SELECT 1 FROM project_documents pd WHERE pd.document_id=d.id)))
  )`, [user.id, user.workspace_id, includeArchived]);
  return rows.map((row) => row.id as string);
}

/** Apply metadata filters only after resolving the caller's readable source IDs. */
export async function filterDocumentIds(user: User, filters: DocumentFilters = {}): Promise<string[]> {
  if(filters.status) oneOf(filters.status,['active','archived'],'status');
  if(filters.format) oneOf(filters.format,['pdf','epub','markdown','latex','office','csv'],'format');
  const parseYear=(input:string|number|undefined):number|undefined=>{
    if(input===undefined) return undefined;
    const year=Number(input);
    if(!Number.isInteger(year)||year<1||year>9999) throw new HttpError(400,'INVALID_YEAR','Year must be between 1 and 9999');
    return year;
  };
  const from=parseYear(filters.year_from);const to=parseYear(filters.year_to);
  if(from!==undefined&&to!==undefined&&from>to) throw new HttpError(400,'INVALID_YEAR_RANGE','Start year must not exceed end year');
  const ids=await visibleDocumentIds(user,filters.project_id,filters.include_archived===true||filters.status==='archived');
  const clauses=['d.id=ANY($1::uuid[])'];const values:unknown[]=[ids];
  const add=(sql:(parameter:string)=>string,value:unknown)=>{values.push(value);clauses.push(sql(`$${values.length}`));};
  if(filters.q) add((p)=>`d.title ILIKE '%' || ${p} || '%'`,filters.q);
  if(filters.author) add((p)=>`EXISTS(SELECT 1 FROM jsonb_array_elements_text(d.metadata->'authors') AS a(value) WHERE a.value ILIKE '%' || ${p} || '%')`,filters.author);
  if(filters.tag) add((p)=>`EXISTS(SELECT 1 FROM jsonb_array_elements_text(d.metadata->'tags') AS t(value) WHERE lower(t.value)=lower(${p}))`,filters.tag);
  if(from!==undefined) add((p)=>`(d.metadata->>'year')::integer>=${p}`,from);
  if(to!==undefined) add((p)=>`(d.metadata->>'year')::integer<=${p}`,to);
  if(filters.format) add((p)=>`d.format=${p}`,filters.format);
  if(filters.status) add((p)=>`d.status=${p}`,filters.status);
  if(clauses.length===1) return ids;
  const {rows}=await db.query(`SELECT d.id FROM documents d WHERE ${clauses.join(' AND ')}`,values);
  return rows.map((row)=>row.id as string);
}
