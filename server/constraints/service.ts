import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getProject } from '../access.js';
import type { PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { checkClientExpiry, denied as outsideGrant, lockExternalGrant, readableRule } from '../external/guard.js';
import { inProject } from '../research/science/evidence.js';
import { validTaskJson } from '../research/task-json.js';
import type { User } from '../types.js';
import { ruleSchema, type Rule } from './rules.js';

export type Revision = {
  constraint_id: string;
  revision: number;
  title: string;
  rule: Rule;
  status: 'draft' | 'proposed' | 'active' | 'superseded' | 'disabled' | 'rejected';
  author_id: string;
  client_id: string | null;
};

export const proposal = z
  .strictObject({
    constraint_id: z.uuid().optional(),
    expected_revision: z.number().int().positive().max(2147483646).optional(),
    title: z.string().trim().min(1).max(160),
    reason: z.string().trim().min(1).max(1200),
    status: z.enum(['draft', 'proposed']).default('proposed'),
    rule: ruleSchema,
  })
  .refine((row) => Boolean(row.constraint_id) === Boolean(row.expected_revision));
export const review = z.strictObject({
  revision: z.number().int().positive().max(2147483647),
  action: z.enum(['submit', 'approve', 'reject', 'disable']),
  reason: z.string().trim().min(1).max(1200),
});
const conflict = () => new HttpError(409, 'constraint_changed', '约束版本或状态已改变，请刷新后重试');
const denied = () => new HttpError(403, 'constraint_forbidden', '请由有权限的人员审阅约束');
const missing = () => new HttpError(404, 'constraint_not_found', '未找到约束或引用版本');

export async function listConstraints(actor: User, projectId: string, activeOnly = true) {
  return inProject(actor, projectId, false, async ({ client }) => {
    const result = await client.query<Revision>(
      `SELECT r.*, c.latest,
      CASE WHEN $2 THEN NULL ELSE (SELECT json_agg(e ORDER BY e.id) FROM constraint_events e
        WHERE e.constraint_id=r.constraint_id AND e.revision=r.revision) END AS events
      FROM project_constraints c JOIN constraint_revisions r ON r.constraint_id=c.id
      WHERE c.project_id=$1 AND (NOT $2 OR r.status='active')
      ORDER BY r.created_at DESC, r.constraint_id, r.revision DESC`,
      [projectId, activeOnly],
    );
    return { items: result.rows };
  });
}

async function record(
  client: PoolClient,
  row: Revision,
  actor: string,
  action: string,
  reason: string,
  external?: string,
) {
  await client.query(
    `INSERT INTO constraint_events(constraint_id,revision,actor_id,client_id,action,reason)
    VALUES ($1,$2,$3,$4,$5,$6)`,
    [row.constraint_id, row.revision, actor, external, action, reason],
  );
}

async function checkScope(client: PoolClient, projectId: string, rule: Rule) {
  const artifact = rule.scope.artifact_id;
  if (
    artifact &&
    !(
      await client.query('SELECT 1 FROM work_artifacts WHERE id=$1 AND project_id=$2 AND head_id IS NOT NULL', [
        artifact,
        projectId,
      ])
    ).rowCount
  )
    throw missing();
  if (
    rule.check.type === 'input_version' &&
    !(
      await client.query(
        `SELECT 1 FROM work_versions v
    JOIN work_artifacts a ON a.id=v.artifact_id WHERE v.id=$1 AND a.project_id=$2 AND v.sealed_at IS NOT NULL`,
        [rule.check.version_id, projectId],
      )
    ).rowCount
  )
    throw missing();
}

export async function proposeConstraint(actor: User, projectId: string, body: unknown, clientId?: string) {
  const input = proposal.safeParse(body);
  if (!input.success || !validTaskJson(body))
    throw new HttpError(400, 'invalid_constraint', '请明确约束范围、单位、上下限与验证依据');
  const data = input.data;
  return inProject(actor, projectId, true, async ({ client, user }) => {
    if ((await getProject(user, projectId, true, client)).status !== 'active') throw denied();
    if (clientId) {
      const grant = await lockExternalGrant(client, clientId, user.id, projectId, 'constraint.propose');
      if (data.status !== 'proposed') throw denied();
      const rules = [data.rule];
      if (data.constraint_id) {
        if (!grant.scopes.includes('constraint.read')) throw outsideGrant();
        // Check both the most recent proposal and the rule it would replace.
        // Serialize with review before allowing the revision head to advance.
        const head = await client.query<{ latest: number }>(
          'SELECT latest FROM project_constraints WHERE project_id=$1 AND id=$2 FOR UPDATE',
          [projectId, data.constraint_id],
        );
        if (!head.rowCount) throw outsideGrant();
        // A concurrent human edit may have committed while we waited. Read
        // its scope under a fresh snapshot, never from the pre-lock join.
        const previous = await client.query<{ rule: Rule }>(
          `SELECT rule FROM constraint_revisions WHERE project_id=$1 AND constraint_id=$2
           AND (revision=$3 OR status='active')`, [projectId, data.constraint_id, head.rows[0].latest],
        );
        if (!previous.rowCount) throw outsideGrant();
        rules.push(...previous.rows.map(r => r.rule));
      }
      const versions = grant.scopes.includes('file.read') ? grant.version_ids : [];
      const artifacts = new Set<string>();
      if (versions.length && rules.some(r => r.scope.artifact_id)) {
        const allowed = await client.query<{ artifact_id: string }>(
          `SELECT v.artifact_id FROM work_versions v JOIN work_artifacts a ON a.id=v.artifact_id
           WHERE a.project_id=$1 AND v.id=ANY($2::uuid[]) AND v.sealed_at IS NOT NULL`, [projectId, versions],
        );
        for (const row of allowed.rows) artifacts.add(row.artifact_id);
      }
      if (!rules.every(rule => readableRule(rule, versions, artifacts))) throw outsideGrant();
    }
    await checkScope(client, projectId, data.rule);
    const id = data.constraint_id ?? randomUUID();
    if (!data.constraint_id)
      await client.query('INSERT INTO project_constraints(id,project_id) VALUES ($1,$2)', [id, projectId]);
    const current = (
      await client.query(
        `UPDATE project_constraints SET latest=latest+1
      WHERE project_id=$1 AND id=$2 AND latest=$3 RETURNING latest`,
        [projectId, id, data.expected_revision ?? 0],
      )
    ).rows[0];
    if (!current) throw conflict();
    const row = (
      await client.query<Revision>(
        `INSERT INTO constraint_revisions
      (project_id,constraint_id,revision,title,rule,author_id,client_id,status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [projectId, id, current.latest, data.title, data.rule, user.id, clientId, data.status],
      )
    ).rows[0];
    await record(client, row, user.id, data.status, data.reason, clientId);
    if (clientId) await checkClientExpiry(client, clientId);
    return row;
  });
}

export async function reviewConstraint(actor: User, projectId: string, id: string, body: unknown) {
  const input = review.safeParse(body);
  if (!input.success || !validTaskJson(body))
    throw new HttpError(400, 'invalid_review', '请注明审阅版本、操作和理由');
  const { revision, action, reason } = input.data;
  return inProject(actor, projectId, true, async ({ client, user }) => {
    const project = await getProject(user, projectId, true, client);
    if (project.status !== 'active') throw denied();
    // Also serializes the first rule being activated with an otherwise rule-free publication.
    await client.query('SELECT pg_advisory_xact_lock(7631043,hashtext($1::uuid::text))', [projectId]);
    const row = (
      await client.query<Revision & { latest: number }>(
        `SELECT r.*,c.latest FROM project_constraints c
      JOIN constraint_revisions r ON r.constraint_id=c.id
      WHERE c.project_id=$1 AND c.id=$2 AND r.revision=$3 FOR UPDATE OF c,r`,
        [projectId, id, revision],
      )
    ).rows[0];
    if (!row) throw missing();
    if (action === 'submit' ? user.id !== row.author_id || row.client_id : !project.can_manage) throw denied();
    if (action !== 'disable' && row.latest !== revision) throw conflict();
    if (row.status !== (action === 'submit' ? 'draft' : action === 'disable' ? 'active' : 'proposed'))
      throw conflict();
    if (action === 'approve') {
      // Only an interactive manager can enter this route. A manager may accept
      // their own client's proposal explicitly, never with the client token.
      await checkScope(client, projectId, row.rule);
      const old = (
        await client.query<Revision>(
          `UPDATE constraint_revisions SET status='superseded'
        WHERE constraint_id=$1 AND status='active' RETURNING *`,
          [id],
        )
      ).rows[0];
      if (old) await record(client, old, user.id, 'superseded', reason);
    }
    const status = { submit: 'proposed', approve: 'active', reject: 'rejected', disable: 'disabled' }[action];
    const updated = (
      await client.query<Revision>(
        `UPDATE constraint_revisions SET status=$3
      WHERE constraint_id=$1 AND revision=$2 RETURNING *`,
        [id, revision, status],
      )
    ).rows[0];
    await record(client, updated, user.id, action, reason);
    return updated;
  });
}
