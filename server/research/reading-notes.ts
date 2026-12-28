import { randomUUID } from 'node:crypto';
import { db } from '../db.js';
import { getDocument, getProject, projectWriteSql, visibleDocumentIds } from '../access.js';
import { HttpError } from '../errors.js';
import { locator, matchesUuid, oneOf, text, uuid } from '../validation.js';
import type { User } from '../types.js';
import { canonicalJson, digest } from './text.js';
import type { ResolvedSelection } from './selection.js';
import { getRevision } from './parsers.js';

interface AnalysisSnapshot {
  analysis_id: string; action_kind: string; data: Record<string, unknown>; selection: ResolvedSelection;
  model: string; action_version: number; provider_revision_id: string;
}
export interface NoteAttachment { document_id: string; revision_id: string; quote: string; locator: Record<string, unknown>; analysis_snapshot: AnalysisSnapshot | null; unavailable?: boolean; stale?: boolean }

export function requestKey(value: string | string[] | undefined): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throw new HttpError(400, 'invalid_idempotency_key', '幂等键长度应为 1–200 字符');
  return value;
}
export async function analysisSnapshot(user: User, id: string, documentId?: string): Promise<AnalysisSnapshot> {
  const row = (await db.query<{ id: string; document_id: string; result: AnalysisSnapshot }>(`SELECT a.id,a.document_id,a.result FROM analysis_artifacts a JOIN research_jobs j ON j.id=a.job_id
    WHERE a.id=$1 AND a.user_id=$2 AND j.status='succeeded'`, [uuid(id), user.id])).rows[0];
  if (!row || !row.result.selection || !row.result.action_kind || (documentId && !matchesUuid(documentId, row.document_id))) throw new HttpError(404, 'analysis_not_found', '找不到本人已完成的选区分析');
  await getDocument(user, row.document_id);
  return { ...row.result, analysis_id: row.id };
}

export async function createAnnotation(user: User, documentId: string, body: Record<string, unknown>, key: string | null) {
  await getDocument(user, documentId);
  const fingerprint = digest(canonicalJson({ documentId, body }));
  if (key) {
    const previous = (await db.query('SELECT * FROM annotations WHERE user_id=$1 AND request_key=$2', [user.id, key])).rows[0];
    if (previous) return replay(previous, fingerprint);
  }
  const revision = await getRevision(documentId, uuid(body.revision_id));
  const snapshot = body.analysis_id ? await analysisSnapshot(user, uuid(body.analysis_id), documentId) : null;
  if (snapshot && !matchesUuid(snapshot.selection.locator.revision_id ?? snapshot.selection.revision_id, revision.id)) throw new HttpError(400, 'revision_mismatch', '分析与摘录的文件版本不一致');
  const quote = snapshot?.selection.quote ?? text(body.quote ?? '', 'quote', 100000, true);
  const location = snapshot?.selection.locator ?? locator(body.locator);
  if (location.revision_id && !matchesUuid(location.revision_id, revision.id)) throw new HttpError(400, 'revision_mismatch', '摘录定位与文件版本不一致');
  const saved = (await db.query(`INSERT INTO annotations(id,user_id,document_id,revision_id,kind,quote,note,color,locator,analysis_snapshot,request_key,request_fingerprint)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING RETURNING *`,
  [randomUUID(), user.id, documentId, revision.id, oneOf(body.kind ?? 'highlight', ['highlight','note','bookmark'], 'kind'), quote, text(body.note ?? '', 'note', 100000, true), text(body.color ?? '#fde68a', 'color', 32), JSON.stringify(location), snapshot ? JSON.stringify(snapshot) : null, key, fingerprint])).rows[0];
  if (saved) return saved;
  return replay((await db.query('SELECT * FROM annotations WHERE user_id=$1 AND request_key=$2', [user.id, key])).rows[0], fingerprint);
}
function replay(row: Record<string, unknown> | undefined, fingerprint: string) {
  if (!row || row.request_fingerprint !== fingerprint) throw new HttpError(409, 'idempotency_conflict', '此保存请求已用于其他内容');
  if (row.deleted_at) throw new HttpError(409, 'annotation_deleted', '该摘录已删除，请明确重新保存');
  return row;
}

export async function createProjectNote(user: User, projectId: string, body: Record<string, unknown>, key: string | null) {
  // Reauthorize before reading a previous result or resolving attached sources.
  // For an ordinary new note the guarded INSERT is the permission check.
  if (key || body.analysis_id || body.annotation_id) await getProject(user, projectId, true);
  const fingerprint = digest(canonicalJson({ projectId, body }));
  if (key) {
    const previous = (await db.query('SELECT * FROM project_notes WHERE user_id=$1 AND request_key=$2', [user.id, key])).rows[0];
    if (previous) return replay(previous, fingerprint);
  }
  const attachments: NoteAttachment[] = [];
  if (body.analysis_id && body.annotation_id) throw new HttpError(400, 'invalid_source', '每次请选择一条摘录或分析');
  if (body.analysis_id) {
    const snapshot = await analysisSnapshot(user, uuid(body.analysis_id));
    const source = snapshot.selection.context[0];
    if (!source) throw new HttpError(400, 'invalid_source', '分析缺少来源');
    attachments.push({ document_id: source.document_id, revision_id: String(snapshot.selection.locator.revision_id ?? snapshot.selection.revision_id), quote: snapshot.selection.quote, locator: snapshot.selection.locator, analysis_snapshot: snapshot });
  } else if (body.annotation_id) {
    const annotation = (await db.query('SELECT * FROM annotations WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL', [uuid(body.annotation_id), user.id])).rows[0];
    if (!annotation) throw new HttpError(404, 'annotation_not_found', '找不到本人摘录');
    await getDocument(user, annotation.document_id);
    attachments.push({ document_id: annotation.document_id, revision_id: annotation.revision_id, quote: annotation.quote, locator: annotation.locator, analysis_snapshot: annotation.analysis_snapshot });
  }
  if (attachments.length) {
    const allowed = await visibleDocumentIds(user, projectId, true);
    if (attachments.some(item => !allowed.includes(item.document_id))) throw new HttpError(403, 'note_source_scope', '请先将来源资料加入目标项目，再发布摘录');
  }
  const saved = (await db.query(`INSERT INTO project_notes(id,project_id,user_id,title,body,attachments,request_key,request_fingerprint)
    SELECT $1,p.id,u.id,$4,$5,$6,$7,$8 FROM projects p JOIN users u ON u.workspace_id=p.workspace_id
    WHERE p.id=$2 AND u.id=$3 AND u.active AND p.workspace_id=$9 AND ${projectWriteSql('p', 'u.id', 'u.role')}
    ON CONFLICT DO NOTHING RETURNING *`, [randomUUID(), projectId, user.id, text(body.title, 'title'), text(body.body ?? '', 'body', 500000, true), JSON.stringify(attachments), key, fingerprint, user.workspace_id])).rows[0];
  if (saved) return saved;
  // Preserve the normal 403/404 distinction on rejection, including a change
  // to membership while the request was resolving its immutable source.
  await getProject(user, projectId, true);
  if (!key) throw new HttpError(403, 'access_changed', '账户或项目权限已变化');
  return replay((await db.query('SELECT * FROM project_notes WHERE user_id=$1 AND request_key=$2', [user.id, key])).rows[0], fingerprint);
}

/** Never return the original quote, generated analysis, or locator to a reader who lost source access. */
export async function filterNoteAttachments<T extends { attachments?: NoteAttachment[] }>(user: User, note: T): Promise<T> {
  const attachments: NoteAttachment[] = [];
  for (const attachment of note.attachments ?? []) {
    try {
      const document = await getDocument(user, attachment.document_id);
      const revision = await getRevision(document.id, attachment.revision_id);
      const sourceRevision = attachment.analysis_snapshot?.selection.revision_id ?? revision.id;
      const index = (await db.query<{ fingerprint: string }>('SELECT fingerprint FROM document_indexes WHERE revision_id=$1', [sourceRevision])).rows[0];
      attachments.push({ ...attachment, stale: document.current_revision_id !== sourceRevision || Boolean(attachment.analysis_snapshot && attachment.analysis_snapshot.selection.source_fingerprint !== index?.fingerprint) });
    } catch (error) {
      if (!(error instanceof HttpError) || ![403,404].includes(error.statusCode)) throw error;
      attachments.push({ unavailable: true } as NoteAttachment);
    }
  }
  return { ...note, attachments };
}
