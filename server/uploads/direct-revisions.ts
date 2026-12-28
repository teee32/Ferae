import type { DocumentMetadata } from '../access.js';
import type { PoolClient } from '../db.js';
import { revisionTransaction } from './revision-transaction.js';
import { HttpError } from '../errors.js';
import type { User } from '../types.js';

interface Asset {
  id: string; filename: string; mime: string; storage_path: string; byte_size: number; hash: string;
}
interface NewDocument {
  kind: 'create'; project?: string; title: string; format: string; metadata: DocumentMetadata;
}
type Target = NewDocument | { kind: 'replace' | 'source'; expected: string | null };

// Match the resumable uploader's lock order. Acquire only after the byte stream
// is closed. Shared locks permit independent uploads by the same account.
const actor = `SELECT id, workspace_id, role FROM users
  WHERE id=$1 AND workspace_id=$2 AND active AND role<>'viewer' FOR SHARE`;

async function createDocument(client: PoolClient, user: User, id: string, target: NewDocument) {
  // Project visibility and editor membership must come from the locked rows.
  // The grant and insert share a round trip, including for standalone files.
  const { rows: [grant] } = await client.query<{ readable: boolean | null; id: string | null }>(`
    WITH actor AS (${actor}), project AS (
      SELECT p.id,p.owner_id,p.visibility,a.id AS actor_id FROM actor a
      JOIN projects p ON p.workspace_id=a.workspace_id AND p.id=$3 FOR SHARE OF p
    ), membership AS (
      SELECT m.role FROM project p JOIN project_members m ON m.project_id=p.id AND m.user_id=p.actor_id
      FOR SHARE OF m
    ), permissions AS (
      SELECT a.id,a.workspace_id,
        (p.owner_id=a.id OR p.visibility='workspace' OR m.role IS NOT NULL) AS readable,
        (p.owner_id=a.id OR (p.visibility='workspace' AND a.role IN ('owner','admin')) OR m.role='editor') AS writable
      FROM actor a LEFT JOIN project p ON true LEFT JOIN membership m ON true
    ), created AS (
      INSERT INTO documents(id,workspace_id,owner_id,title,format,metadata)
      SELECT $4,workspace_id,id,$5,$6,$7 FROM permissions WHERE $3::uuid IS NULL OR writable
      RETURNING id
    )
    SELECT p.readable,c.id FROM permissions p LEFT JOIN created c ON true`,
  [user.id, user.workspace_id, target.project ?? null, id, target.title, target.format, target.metadata]);
  if (!grant) throw new HttpError(403, 'READ_ONLY', 'Your account cannot change shared content');
  if (!grant.id) {
    if (!grant.readable) throw new HttpError(404, 'PROJECT_NOT_FOUND', 'Project not found');
    throw new HttpError(403, 'PROJECT_READ_ONLY', 'This project is read-only for your account');
  }
}

/** Owns the exclusively created file from validation through publication.
 * A lost COMMIT reply cannot turn a committed immutable revision into a missing file. */
export async function persistDirectRevision(user: User, document: string, file: Asset, prepare: () => Target) {
  const revision = { id: file.id, document_id: document, storage_path: file.storage_path, hash: file.hash };
  await revisionTransaction([revision], async client => {
    const target = prepare();
    if (target.kind === 'create') await createDocument(client, user, document, target);
    else {
      const { rows: [current] } = await client.query<{ current_revision_id: string | null }>(`
        WITH actor AS (${actor})
        SELECT d.current_revision_id FROM actor a JOIN documents d
        ON d.owner_id=a.id AND d.workspace_id=a.workspace_id WHERE d.id=$3 FOR UPDATE OF d`,
      [user.id, user.workspace_id, document]);
      if (!current) throw new HttpError(403, 'DOCUMENT_READ_ONLY', '资料编辑权限已撤销');
      if (current.current_revision_id !== target.expected) {
        if (target.kind === 'source') throw new HttpError(409, 'revision_conflict', '源码已被更新，请刷新后重试');
        throw new HttpError(409, 'REVISION_CONFLICT', '资料已有更新版本，请重新选择上传目标');
      }
    }
    await client.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size)
      VALUES($1,$2,$3,$4,$5,$6,$7)`, [file.id, document, file.hash, file.filename, file.mime, file.storage_path, file.byte_size]);
    await client.query('UPDATE documents SET current_revision_id=$2,version=version+1,updated_at=now() WHERE id=$1', [document, file.id]);
    if (target.kind === 'create' && target.project) {
      await client.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [target.project, document]);
    }
  });
}
