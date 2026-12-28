import { randomUUID } from 'node:crypto';
import { projectReadSql } from '../access.js';
import { readableInputs } from '../research/input-access.js';
import type { PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { evaluate, locateBoundary, resolveGroups, type Boundary, type Groups, type Resolved, type Target } from './policy.js';
import { editableSource, saveSnapshot, snapshot, stale, type EditTransaction, type Head, type Snapshot } from './source.js';

export async function boundaries(client: PoolClient, head: Head, job?: string | null) {
  return (await client.query<Boundary>(`SELECT id,revision_id,job_id,path,kind,object_id,anchor
    FROM edit_boundaries WHERE document_id=$1 AND ($2 OR job_id IS NULL OR job_id=$3) ORDER BY created_at,id`,
    [head.document, job === undefined, job ?? null])).rows;
}

export async function editContext(client: PoolClient, source: Snapshot, path?: string, job?: string) {
  const rules = await boundaries(client, source.head, job);
  const inspected = path ? source.inspect(path) : undefined;
  return {
    revision_id: source.revision.id,
    paths: Object.keys(source.files).filter(editableSource),
    boundaries: rules.map(rule => locateBoundary(source, rule)),
    ...(inspected && { path, objects: inspected.objects.items, unavailable: inspected.objects.unavailable }),
  };
}

export async function checkTask(client: PoolClient, head: Head, job: string) {
  // A task may be narrower than the owner's document permission. Recheck
  // the pinned project and its readable descendants even after publication.
  const row = await client.query(`SELECT project_id,revision_id,payload->'knowledge' AS knowledge
    FROM research_jobs WHERE id=$1 AND user_id=$2 AND document_id=$3 AND workspace_id=$4
      AND kind='research_task' AND payload->>'edit_mode' IN ('review','apply')`,
  [job, head.user, head.document, head.workspace_id]);
  const task = row.rows[0];
  if (!task || (task.project_id && !await readableInputs(client, { id: head.user, workspace_id: head.workspace_id },
    task.project_id, [{ document_id: head.document, revision_id: task.revision_id }], true))) {
    throw new HttpError(404, 'task_not_found', '找不到编辑任务');
  }
  if (!task.knowledge) return;
  // A document owner might have lost a separate source used to write this
  // proposal. Its ID must not be a shortcut around research job access.
  const { lockReferences, checkReferences } = await import('../knowledge/references.js');
  const source = { id: job, project_id: task.project_id, kind: 'research_task' as const, payload: { knowledge: task.knowledge } };
  await lockReferences(source, { client, projectId: task.project_id, user: { workspace_id: head.workspace_id } });
  return () => checkReferences(source, client, true);
}

export async function protect(client: PoolClient, source: Snapshot, target: Target, job?: string, existing?: string) {
  if (job) await checkTask(client, source.head, job);
  const { text, objects } = source.inspect(target.path);
  const { start, end } = objects.resolve(target);
  const duplicate = await client.query(`SELECT 1 FROM edit_boundaries WHERE document_id=$1
    AND job_id IS NOT DISTINCT FROM $2::uuid AND path=$3 AND kind=$4 AND object_id=$5 AND id IS DISTINCT FROM $6::uuid`,
    [source.head.document, job, target.path, target.kind, target.object_id, existing]);
  if (duplicate.rowCount) throw new HttpError(409, 'already_protected', '同一范围内已保护该对象');
  const anchor = { start, end, excerpt: text.slice(start, Math.min(start + 160, end)).replace(/[\uD800-\uDFFF]$/u, '') };
  const id = existing ?? randomUUID();
  const values = [id, source.head.document, source.revision.id, job ?? null, target.path, target.kind, target.object_id, anchor];
  const result = await client.query(existing
    ? `UPDATE edit_boundaries SET revision_id=$3,job_id=$4,path=$5,kind=$6,object_id=$7,anchor=$8 WHERE id=$1 AND document_id=$2`
    : `INSERT INTO edit_boundaries(id,document_id,revision_id,job_id,path,kind,object_id,anchor)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, values);
  if (!result.rowCount) throw new HttpError(404, 'boundary_not_found', '找不到编辑约束');
  return { id };
}

interface Proposal {
  id: string; revision_id: string; job_id: string | null; groups: Resolved[];
  accepted_groups: string[] | null; applied_revision_id: string | null;
}

// A list can disclose model-provided group names even without proposal text.
// Walk only paths up from this document. Keep user-created proposals visible
// without requiring a project. Do not lock every entry or issue per-item reads.
export async function listProposals(client: PoolClient, head: Head) {
  const { unavailableTaskKnowledge } = await import('../knowledge/references.js');
  const result = await client.query(`WITH RECURSIVE scope AS (
      SELECT p.id,p.parent_id FROM project_documents pd JOIN projects p ON p.id=pd.project_id
      WHERE pd.document_id=$1 AND p.workspace_id=$4 AND ${projectReadSql('p', '$3')}
      UNION
      SELECT p.id,p.parent_id FROM projects p JOIN scope s ON s.parent_id=p.id
      WHERE p.workspace_id=$4 AND ${projectReadSql('p', '$3')}
    )
    SELECT q.id,q.revision_id,q.job_id,q.accepted_groups,q.applied_revision_id,q.created_at
    FROM edit_proposals q LEFT JOIN research_jobs task ON task.id=q.job_id
    WHERE q.document_id=$1 AND (q.job_id IS NULL OR (
      task.user_id=$3 AND task.workspace_id=$4 AND task.document_id=q.document_id
      AND task.revision_id=q.revision_id AND task.kind='research_task'
      AND task.payload->>'edit_mode' IN ('review','apply')
      AND (task.project_id IS NULL OR task.project_id IN (SELECT id FROM scope))
      AND NOT ${unavailableTaskKnowledge}
    )) ORDER BY q.created_at DESC,q.id LIMIT 100`, [head.document, false, head.user, head.workspace_id]);
  return { items: result.rows };
}

async function load(client: PoolClient, head: Head, id: string) {
  const proposal = (await client.query<Proposal>(`SELECT id,revision_id,job_id,groups,accepted_groups,applied_revision_id
    FROM edit_proposals WHERE document_id=$1 AND id=$2`, [head.document, id])).rows[0];
  if (!proposal) throw new HttpError(404, 'proposal_not_found', '找不到提案');
  const recheck = proposal.job_id ? await checkTask(client, head, proposal.job_id) : undefined;
  return { proposal, recheck };
}

export async function propose(client: PoolClient, source: Snapshot, groups: Groups, job?: string) {
  const resolved = resolveGroups(source, groups);
  const id = randomUUID();
  await client.query(`INSERT INTO edit_proposals(id,document_id,revision_id,job_id,groups) VALUES($1,$2,$3,$4,$5)`,
    [id, source.head.document, source.revision.id, job, JSON.stringify(resolved)]);
  return id;
}

export async function review(client: PoolClient, head: Head, id: string) {
  const { proposal, recheck } = await load(client, head, id);
  const source = await snapshot(client, head, proposal.revision_id);
  const rules = await boundaries(client, head, proposal.job_id);
  const status = proposal.applied_revision_id ? 'applied' : proposal.revision_id !== head.current_revision_id ? 'stale' : 'pending';
  const groups = proposal.groups.map(group => {
    const { conflicts, files } = evaluate(source, [group], rules);
    return { ...group, conflicts, selectable: status === 'pending' && !conflicts.length && files.size > 0 };
  });
  await recheck?.();
  return { ...proposal, groups, status, current_revision_id: head.current_revision_id };
}

export async function accept(tx: EditTransaction, head: Head, id: string, selected: string[]) {
  const { proposal, recheck } = await load(tx.client, head, id);
  if (proposal.applied_revision_id) throw new HttpError(409, 'proposal_applied', '提案已应用');
  if (proposal.revision_id !== head.current_revision_id) stale();
  const groups = proposal.groups.filter(group => selected.includes(group.id));
  if (!groups.length || groups.length !== selected.length) throw new HttpError(400, 'invalid_groups', '请选择完整的修改组');
  const source = await snapshot(tx.client, head);
  const rules = await boundaries(tx.client, head, proposal.job_id);
  const resolved = resolveGroups(source, groups);
  for (const [index, group] of resolved.entries()) {
    for (const [i, change] of group.changes.entries()) {
      const pinned = groups[index].changes[i];
      if (change.start !== pinned.start || change.end !== pinned.end || change.before !== pinned.before) {
        throw new HttpError(409, 'locator_changed', '对象定位方式已变更，请重新生成提案');
      }
    }
  }
  // Check both the independent units shown in review and their combined effect.
  for (const group of resolved) {
    const { conflicts, files } = evaluate(source, [group], rules);
    if (conflicts.length || !files.size) throw new HttpError(409, 'edit_blocked', '修改组受到保护或无效，请重新检查提案');
  }
  const combined = evaluate(source, resolved, rules);
  if (combined.conflicts.length || !combined.files.size) throw new HttpError(409, 'edit_blocked', '组合修改受到保护或无效');
  const saved = await saveSnapshot(tx, source, combined.files);
  if (proposal.job_id) await checkTask(tx.client, head, proposal.job_id);
  await tx.client.query('UPDATE edit_proposals SET accepted_groups=$2,applied_revision_id=$3 WHERE id=$1',
    [id, selected, saved.revision_id]);
  await recheck?.();
  return saved;
}
