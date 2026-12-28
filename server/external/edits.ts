import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getProject } from '../access.js';
import { requireUser } from '../auth.js';
import type { PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { inProject } from '../research/science/evidence.js';
import { canonicalJson, digest } from '../research/text.js';
import {
  beginVersion,
  insertChunk,
  lockWriter,
  parseContent,
  seal,
  versionMetadata,
  type Version,
} from '../runs/versions.js';
import type { User } from '../types.js';
import { uuid } from '../validation.js';
import { audit, type Principal } from './clients.js';
import { checkClientExpiry, denied, lockExternalGrant } from './guard.js';
import type { Call } from './schemas.js';

type Suggestion = Extract<Call, { name: 'propose_edit' }>['arguments'];
type Delta = { before_text: string; after_text: string };
const validText = new Set(['markdown', 'draft', 'text', 'json', 'csv', 'beam-model']);
const conflict = () => new HttpError(409, 'edit_changed', '文件、提议或审阅状态已更新，请查看当前版本');
const invalid = () =>
  new HttpError(422, 'invalid_edit', '只接受有效的小型文本文件。原文须唯一匹配，替换内容须有变化');
const review = z.strictObject({
  action: z.enum(['accept', 'reject']),
  operation_hash: z.string().regex(/^[0-9a-f]{64}$/),
});
const limit = 512 * 1024;

async function applyDelta(client: PoolClient, base: Version, { before_text, after_text }: Delta) {
  if (!base.sealed_at || base.byte_size > limit || !validText.has(base.kind) || before_text === after_text)
    throw invalid();
  const rows = await client.query<{ content: Buffer }>(
    'SELECT content FROM work_chunks WHERE version_id=$1 ORDER BY ordinal',
    [base.id],
  );
  const bytes = Buffer.concat(rows.rows.map((row) => row.content));
  if (bytes.length !== base.byte_size || digest(bytes) !== base.sha256) throw invalid();
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw invalid();
  }
  const offset = text.indexOf(before_text);
  if (offset < 0 || text.indexOf(before_text, offset + 1) !== -1) throw invalid();
  // Concatenate literal strings. Do not interpret replacement tokens, code,
  // regex, HTML or instructions embedded in a suggestion.
  const edited = text.slice(0, offset) + after_text + text.slice(offset + before_text.length);
  if (edited.includes('\0') || Buffer.byteLength(edited) > limit) throw invalid();
  if (base.kind === 'json' || base.kind === 'beam-model') {
    try {
      JSON.parse(edited);
    } catch {
      throw invalid();
    }
  }
  return Buffer.from(edited);
}

async function pinned(client: PoolClient, project: string, issuer: string, clientId: string, versionId: string) {
  const grant = await lockExternalGrant(client, clientId, issuer, project, 'file.propose');
  if (!grant.scopes.includes('file.read') || !grant.version_ids.includes(versionId)) throw denied();
  const version = await versionMetadata(client, versionId);
  if (version.project_id !== project || !version.sealed_at) throw denied();
  return version;
}

const summary = 'id,status,operation_hash,version_id,result_version_id';
export async function suggestEdit({ user, grant }: Principal, request: Suggestion) {
  const { version_id, before_text, after_text, rationale, idempotency_key } = request;
  return inProject(user, grant.project_id, true, async ({ client }) => {
    const version = await pinned(client, grant.project_id, user.id, grant.id, version_id);
    const content = await applyDelta(client, version, request);
    const hash = digest(
      canonicalJson({ client: grant.id, version_id, before_text, after_text, rationale, sha256: digest(content) }),
    );
    const inserted = await client.query(
      `INSERT INTO external_edit_proposals(
      id,project_id,client_id,version_id,request_id,operation_hash,before_text,after_text,rationale)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(client_id,request_id) DO NOTHING RETURNING ${summary}`,
      [
        randomUUID(),
        grant.project_id,
        grant.id,
        version.id,
        idempotency_key,
        hash,
        before_text,
        after_text,
        rationale,
      ],
    );
    const row =
      inserted.rows[0] ??
      (
        await client.query(
          `SELECT ${summary} FROM external_edit_proposals
      WHERE client_id=$1 AND request_id=$2`,
          [grant.id, idempotency_key],
        )
      ).rows[0];
    if (!row || row.operation_hash !== hash) throw conflict();
    await checkClientExpiry(client, grant.id);
    return row;
  });
}

export async function editStatus({ user, grant }: Principal, id: string) {
  return inProject(user, grant.project_id, true, async ({ client }) => {
    const row = (
      await client.query(
        `SELECT ${summary} FROM external_edit_proposals WHERE id=$1 AND project_id=$2 AND client_id=$3`,
        [id, grant.project_id, grant.id],
      )
    ).rows[0];
    if (!row) throw denied();
    return row;
  });
}

async function list(user: User, project: string) {
  return inProject(user, project, true, async ({ client, user }) => {
    const { can_manage } = await getProject(user, project, true, client);
    const results = await client.query(
      `SELECT p.id,p.client_id,c.label,p.version_id,p.operation_hash,p.created_at,p.status,
      p.reviewed_by,p.reviewed_at,p.result_version_id,p.rationale,p.before_text,p.after_text,
      a.kind,a.head_id=p.version_id AS current_head,(c.revoked_at IS NULL AND c.expires_at>clock_timestamp()) AS available
      FROM external_edit_proposals p JOIN external_clients c ON c.id=p.client_id AND c.project_id=p.project_id
      JOIN work_versions v ON v.id=p.version_id JOIN work_artifacts a ON a.id=v.artifact_id AND a.project_id=p.project_id
      WHERE p.project_id=$1 AND (c.user_id=$2 OR $3)
      ORDER BY (p.status='pending') DESC,p.created_at DESC LIMIT 50`,
      [project, user.id, can_manage],
    );
    return { items: results.rows };
  });
}

async function decide(actor: User, project: string, proposal: string, raw: unknown) {
  const parsed = review.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, 'invalid_review', '请选择要审阅的原提议');
  return inProject(actor, project, true, async ({ client, user }) => {
    const { can_manage } = await getProject(user, project, true, client);
    const row = (
      await client.query(
        `SELECT p.*,c.user_id FROM external_edit_proposals p
      JOIN external_clients c ON c.id=p.client_id AND c.project_id=p.project_id
      WHERE p.id=$1 AND p.project_id=$2 AND (c.user_id=$3 OR $4) FOR UPDATE OF p`,
        [proposal, project, user.id, can_manage],
      )
    ).rows[0];
    if (!row) throw denied();
    const accept = parsed.data.action === 'accept';
    if (row.status !== 'pending' || parsed.data.operation_hash !== row.operation_hash) throw conflict();
    let result: string | undefined;
    if (accept) {
      if (row.user_id !== user.id) await lockWriter(client, row.user_id, project);
      const base = await pinned(client, project, row.user_id, row.client_id, row.version_id);
      const bytes = await applyDelta(client, base, row);
      const sha256 = digest(bytes);
      const { client_id, version_id, before_text, after_text, rationale } = row;
      if (
        digest(canonicalJson({ client: client_id, version_id, before_text, after_text, rationale, sha256 })) !==
        row.operation_hash
      )
        throw conflict();
      // The reviewer cannot turn an automated change into a human edit.
      // Reuse optimistic head checking, current policies and immutable storage.
      const draft = await beginVersion(
        client,
        row.user_id,
        {
          project_id: project,
          kind: base.kind,
          artifact_id: base.artifact_id,
          expected_version_id: base.id,
          input_version_ids: base.input_version_ids,
        },
        parseContent({ sha256, byte_size: bytes.length }),
        { key: 'external-edit:' + proposal, hash: row.operation_hash },
      );
      await client.query('UPDATE work_versions SET external_client_id=$2 WHERE id=$1', [draft.id, client_id]);
      if (bytes.length) await insertChunk(client, draft.id, 0, sha256, bytes);
      result = (await seal(client, draft, true)).id;
    }
    const updated = await client.query(
      `UPDATE external_edit_proposals SET status=$2,reviewed_by=$3,
      reviewed_at=clock_timestamp(),result_version_id=$4 WHERE id=$1 RETURNING ${summary}`,
      [proposal, accept ? 'accepted' : 'rejected', user.id, result],
    );
    await audit(
      client,
      { id: row.client_id, user_id: row.user_id },
      'session',
      'review_edit',
      updated.rows[0].status,
      { actor: user.id, hash: row.operation_hash, inputs: [row.version_id], target: result ?? proposal },
    );
    if (accept) await checkClientExpiry(client, row.client_id);
    return updated.rows[0];
  });
}

export function registerEditReviews(app: FastifyInstance) {
  const root = '/api/v1/projects/:projectId/external-edits';
  app.get<{ Params: { projectId: string } }>(root, (request) =>
    list(requireUser(request), uuid(request.params.projectId)),
  );
  app.post<{ Params: { projectId: string; id: string } }>(root + '/:id/review', (request) =>
    decide(requireUser(request), uuid(request.params.projectId), uuid(request.params.id), request.body),
  );
}
