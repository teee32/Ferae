import { projectReadSql } from '../access.js';
import { db, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import type { User } from '../types.js';

// contexts(id, project_id, document_ids) contains either one prompt or a
// page of saved answers. Walk up from the actual linked documents, traversing
// only readable parents. This is the inverse of visibleDocumentIds' project
// tree without enumerating the rest of the library for each history item.
function readableContexts(lock: boolean) {
  return `
    docs AS MATERIALIZED (
      SELECT d.id,d.owner_id FROM documents d
      JOIN users u ON u.id=$1 AND u.active AND u.workspace_id=d.workspace_id
      WHERE d.workspace_id=$2 AND d.id IN (SELECT unnest(document_ids) FROM contexts)
      ${lock ? 'ORDER BY d.id FOR SHARE OF d,u' : ''}
    ), links AS MATERIALIZED (
      SELECT pd.project_id,pd.document_id FROM project_documents pd
      JOIN docs d ON d.id=pd.document_id
    ), paths(document_id,id,parent_id) AS (
      SELECT l.document_id,p.id,p.parent_id FROM links l JOIN projects p ON p.id=l.project_id
      WHERE p.workspace_id=$2 AND ${projectReadSql('p')}
      UNION
      SELECT path.document_id,p.id,p.parent_id FROM paths path JOIN projects p ON p.id=path.parent_id
      WHERE p.workspace_id=$2 AND ${projectReadSql('p')}
    ), permitted AS (
      SELECT c.id FROM contexts c
      WHERE cardinality(c.document_ids)>0 AND NOT EXISTS (
        SELECT 1 FROM unnest(c.document_ids) needed(id) LEFT JOIN docs d ON d.id=needed.id
        WHERE d.id IS NULL OR NOT (
          (c.project_id IS NULL AND d.owner_id=$1)
          OR EXISTS (SELECT 1 FROM paths p WHERE p.document_id=d.id AND (c.project_id IS NULL OR c.project_id=p.id))
        )
      )
    )`;
}

export const scopeChanged = () => new HttpError(403, 'scope_changed', '资料权限已变化，回答未发布');

/** Never hold locks across a model call. At publication, lock the rows
 * supporting this exact snapshot through the final INSERT. Under REPEATABLE
 * READ, concurrent removal of an observed grant raises a serialization error. */
export async function checkConversationScope(
  user: User, project: string | undefined, documents: string[], client?: PoolClient,
) {
  const { rows } = await (client ?? db).query<{ projects: string[] }>(`
    WITH RECURSIVE contexts(id,project_id,document_ids) AS (VALUES (1,$3::uuid,$4::uuid[])),
    ${readableContexts(!!client)}
    SELECT ARRAY(SELECT DISTINCT id FROM paths) AS projects FROM permitted`,
  [user.id, user.workspace_id, project, documents]);
  const context = rows[0];
  if (!context) throw scopeChanged();
  if (client && context.projects.length) {
    await client.query('SELECT id FROM projects WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE', [context.projects]);
    await client.query(`SELECT project_id FROM project_members WHERE user_id=$1 AND project_id=ANY($2::uuid[])
      ORDER BY project_id FOR SHARE`, [user.id, context.projects]);
    // Follow the same parent-before-child order as a project deletion. Links
    // to inaccessible projects do not support the grant and need no lock.
    await client.query(`SELECT project_id FROM project_documents
      WHERE project_id=ANY($1::uuid[]) AND document_id=ANY($2::uuid[])
      ORDER BY project_id,document_id FOR SHARE`, [context.projects, documents]);
  }
}

// Only use persisted context for permission checks. V1 has citations alone,
// the platform stores document IDs, and newer answers also pin revisions.
const dependencies = `
  SELECT CASE WHEN pg_input_is_valid(pin->>'document_id','uuid')
              THEN (pin->>'document_id')::uuid END AS document_id,
         pin->>'revision_id' AS revision_id
  FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(c.citations)='array' THEN c.citations ELSE '[]'::jsonb END
    || coalesce(c.input_dependencies,'[]'::jsonb)) pin
  UNION ALL SELECT unnest(c.context_document_ids),NULL`;

type ScienceHistory = { client: PoolClient } & ({ kind: 'questions' } | { kind: 'answer'; id: string });

/** Apply visibility before LIMIT and in one snapshot. A citation readable
 * elsewhere cannot stand in for its link to the conversation's project.
 * As in visibleDocumentIds(..., true), readable archived sources retain history. */
export async function conversationHistory(user: User, projectId?: string, science?: ScienceHistory) {
  const labels = science?.kind === 'questions';
  const selected = science?.kind === 'answer';
  // Only the question selector can retain an author's own label after an
  // unlink. Every original input must be known and still theirs. A grant
  // from another project never substitutes for ownership or unlocks answers.
  const ownQuestion = labels ? `OR (c.context_project_id=$3 AND cardinality(c.context_document_ids)>0
      AND NOT EXISTS (
        SELECT FROM (${dependencies}) dep WHERE NOT EXISTS (
          SELECT FROM documents d WHERE d.id=dep.document_id AND d.workspace_id=$2
            AND d.owner_id=$1 AND d.id=ANY(c.context_document_ids)
        )
      ))` : '';
  const args = [user.id, user.workspace_id, projectId ?? null];
  if (selected) args.push(science.id);
  const { rows } = await (science?.client ?? db).query(`WITH RECURSIVE scope(root,id) AS (
      SELECT p.id,p.id FROM projects p WHERE p.workspace_id=$2 AND ${projectReadSql('p')}
        AND p.id IN (SELECT project_id FROM research_conversations
          WHERE user_id=$1 AND ($3::uuid IS NULL OR project_id=$3))
      UNION
      SELECT s.root,child.id FROM scope s JOIN projects child ON child.parent_id=s.id
        WHERE child.workspace_id=$2 AND ${projectReadSql('child')}
    )
    SELECT c.id,c.question${labels ? '' : ',c.answer,c.citations,c.created_at,c.project_id'}
    FROM research_conversations c
    WHERE c.user_id=$1 AND ($3::uuid IS NULL OR c.project_id=$3)
      ${selected ? 'AND c.id=$4' : ''}
      AND EXISTS (SELECT FROM users WHERE id=$1 AND workspace_id=$2 AND active)
      AND (c.context_project_id IS NULL OR c.project_id=c.context_project_id)
      AND (c.project_id IS NULL OR EXISTS (SELECT FROM scope WHERE root=c.project_id))
      AND jsonb_typeof(c.citations)='array' AND c.citations<>'[]'::jsonb
      AND (NOT EXISTS (
        SELECT FROM (${dependencies}) dep WHERE NOT EXISTS (
          SELECT FROM documents d WHERE d.id=dep.document_id AND d.workspace_id=$2
            AND (dep.revision_id IS NULL OR EXISTS (
              SELECT FROM document_revisions r WHERE r.document_id=d.id
                AND r.id=CASE WHEN pg_input_is_valid(dep.revision_id,'uuid') THEN dep.revision_id::uuid END
            ))
            AND ((c.project_id IS NULL AND d.owner_id=$1) OR EXISTS (
              SELECT FROM project_documents pd JOIN projects p ON p.id=pd.project_id
              WHERE pd.document_id=d.id AND p.workspace_id=$2
                AND ((c.project_id IS NULL AND ${projectReadSql('p')})
                  OR EXISTS (SELECT FROM scope WHERE root=c.project_id AND id=p.id))
            ))
        )
      ) ${ownQuestion})
    ORDER BY c.created_at DESC,c.id LIMIT 50`, args);
  return { items: rows };
}
