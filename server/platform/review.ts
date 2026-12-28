import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getProject } from '../access.js';
import { array, bool, choice, id, integer, nullable, obj, str, type ContractMap } from '../api-schema.js';
import { requireUser } from '../auth.js';
import { transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { validTaskJson } from '../research/task-json.js';
import { versionSchema } from '../runs/contracts.js';
import { lockWriter, type Version } from '../runs/versions.js';
import type { User } from '../types.js';
import { uuid } from '../validation.js';
import { checkInputs } from './orchestration/store.js';
import type { Prepared } from './orchestration/policy.js';
import { lines, reviewChanges } from './changes.js';
import { objectRanges } from './object-protection.js';
import { protections } from './protection.js';
import { asText, missingVersion, pinnedVersion, publishBytes, textLimit, versionBytes } from './versions.js';

const range = z.strictObject({ start: z.int().positive(), end: z.int().positive() }).refine(v => v.start <= v.end);
const update = z.strictObject({ head_id: z.uuid().toLowerCase(), revision: z.int().nonnegative(), ranges: z.array(range).max(64) });
const accept = z.strictObject({ head_id: z.uuid().toLowerCase(), groups: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).max(256) });
const invalid = () => new HttpError(400, 'invalid_review', '请检查基线、行号和所选修改');
const conflict = () => new HttpError(409, 'version_conflict', '头版本或保护已更新，请重新审阅');
export const editable = (kind: string) => ['md', 'markdown', 'draft'].includes(kind);

export async function saveProposal(client: PoolClient, job: string, base: Version, candidate: string, inputIds: string[]) {
  if (!editable(base.kind) || !validTaskJson(candidate) || Buffer.byteLength(candidate) > textLimit ||
      !inputIds.includes(base.id)) throw invalid();
  const text = asText(await versionBytes(client, base));
  if (text === candidate) throw new HttpError(409, 'no_changes', '候选和原文一致');
  // Bound worst-case diff work before storing a candidate that could never be reviewed.
  reviewChanges(text, candidate, text, []);
  const proposal = randomUUID();
  await client.query('INSERT INTO agent_proposals(id,job_id,base_id,candidate,input_ids) VALUES($1,$2,$3,$4,$5)',
    [proposal, job, base.id, candidate, inputIds]);
  return proposal;
}

async function lockedHead(client: PoolClient, actor: User, artifact: string) {
  const key = (await client.query('SELECT project_id FROM work_artifacts WHERE id=$1', [artifact])).rows[0];
  if (!key) throw missingVersion();
  const user = await lockWriter(client, actor.id, key.project_id);
  const row = (await client.query('SELECT head_id FROM work_artifacts WHERE id=$1 FOR UPDATE', [artifact])).rows[0];
  if (!row?.head_id) throw missingVersion();
  const head = await pinnedVersion(client, key.project_id, row.head_id);
  if (!editable(head.kind)) throw invalid();
  return { head, user };
}

async function protection(user: User, artifact: string, changes?: z.infer<typeof update>) {
  return transaction(async client => {
    const { head, user: writer } = await lockedHead(client, user, artifact);
    const policy = await protections(client, head);
    if (!changes) return { head_id: head.id, revision: policy.revision, ranges: policy.ranges ?? [],
      needs_confirmation: policy.ranges === null };
    if (!(await getProject(writer, head.project_id, true, client)).can_manage) {
      throw new HttpError(403, 'PROJECT_MANAGER_REQUIRED', '保护范围需要项目管理权限');
    }
    if (changes.head_id !== head.id || policy.revision !== changes.revision) throw conflict();
    const count = lines(asText(await versionBytes(client, head))).length;
    const ranges = changes.ranges.sort((a, b) => a.start - b.start);
    if (ranges.some((item, index) => item.end > count || (index && item.start <= ranges[index - 1].end))) throw invalid();
    await client.query(`INSERT INTO agent_protection(artifact_id,version_id,ranges,author_id) VALUES($1,$2,$3,$4)
      ON CONFLICT(artifact_id) DO UPDATE SET revision=agent_protection.revision+1, version_id=$2,
        ranges=$3,author_id=$4,updated_at=clock_timestamp()`, [artifact, head.id, JSON.stringify(ranges), user.id]);
    return { head_id: head.id, revision: policy.revision + 1, ranges, needs_confirmation: false };
  });
}

async function proposal(actor: User, id: string, selection?: z.infer<typeof accept>) {
  return transaction(async client => {
    const row = (await client.query<{
      artifact_id: string; base_id: string; candidate: string; applied_id: string | null;
      input_ids: string[]; job_id: string; project_id: string; selection: string[] | null;
    }>(`SELECT p.*,v.artifact_id,j.project_id FROM agent_proposals p JOIN research_jobs j ON j.id=p.job_id
      JOIN work_versions v ON v.id=p.base_id WHERE p.id=$1 AND j.user_id=$2 AND j.workspace_id=$3
        AND j.status='succeeded' FOR UPDATE OF p`, [id, actor.id, actor.workspace_id])).rows[0];
    if (!row) throw new HttpError(404, 'proposal_not_found', '找不到修改提案');
    const { head, user } = await lockedHead(client, actor, row.artifact_id);
    // The proposal can contain text from explicitly shared predecessors.
    // Check the same pinned sources even when the requester knows its UUID.
    const context = await client.query<Prepared>(`WITH RECURSIVE selected(job_id,group_id,spec,pin) AS (
        SELECT job_id,group_id,spec,pin FROM agent_tasks WHERE job_id=$1
        UNION
        SELECT t.job_id,t.group_id,t.spec,t.pin FROM selected s JOIN agent_tasks t
          ON t.group_id=s.group_id AND (s.spec->'share_from') ? t.task_key
      ) SELECT spec,pin FROM selected`, [row.job_id]);
    await checkInputs(client, user, head.project_id, context.rows);
    if (head.project_id !== row.project_id) throw missingVersion();
    const base = await pinnedVersion(client, head.project_id, row.base_id);
    if (selection && row.applied_id) {
      if (JSON.stringify(row.selection) !== JSON.stringify(selection.groups)) throw conflict();
      return { version: await pinnedVersion(client, head.project_id, row.applied_id) };
    }
    const identity = { id, artifact_id: head.artifact_id, base_id: base.id, head_id: head.id, applied_id: row.applied_id };
    const original = asText(await versionBytes(client, base));
    // Once applied, these groups are a receipt. Later edits and protection
    // changes cannot alter the selection or turn the merge into a conflict.
    if (row.applied_id) return {
      ...identity, accepted_group_ids: row.selection, groups: reviewChanges(original, row.candidate, original, []).groups,
    };
    const { ranges } = await protections(client, head);
    const current = asText(await versionBytes(client, head));
    const objects = await objectRanges(client, head, row.job_id, current);
    const review = reviewChanges(original, row.candidate, current, ranges && objects ? [...ranges, ...objects] : null);
    if (!selection) return { ...identity, groups: review.groups };
    if (selection.head_id !== head.id) throw conflict();
    const bytes = Buffer.from(review.accept(selection.groups));
    if (bytes.length > textLimit) throw invalid();
    const version = await publishBytes(client, actor.id, {
      project_id: head.project_id, artifact_id: head.artifact_id, kind: head.kind,
      expected_version_id: head.id, input_version_ids: row.input_ids,
    }, bytes, { run: row.job_id });
    await client.query('UPDATE agent_proposals SET selection=$2,applied_id=$3 WHERE id=$1', [id, selection.groups, version.id]);
    return { version };
  });
}

const fields = { head_id: id, revision: integer, ranges: array(obj({ start: integer, end: integer }, ['start', 'end'])) };
const policy = obj({ ...fields, needs_confirmation: bool }, [...Object.keys(fields), 'needs_confirmation']);
const groups = array(obj({ id: str, at: integer, before: str, after: str, reason: nullable(choice('protected', 'conflict')) },
  ['id', 'at', 'before', 'after', 'reason']));
export const reviewContracts: ContractMap = {
  'GET /artifacts/:id/agent-protection': { summary: 'Inspect protected Markdown lines on the current head', response: { 200: policy } },
  'PUT /artifacts/:id/agent-protection': { summary: 'Replace protected line ranges as project manager',
    body: obj(fields, Object.keys(fields)), response: { 200: policy } },
  'GET /agent-proposals/:id': { summary: 'Review changes against the current head or read the applied selection',
    response: { 200: obj({ id, artifact_id: id, base_id: id, head_id: id, applied_id: nullable(id), accepted_group_ids: array(str), groups },
      ['id', 'artifact_id', 'base_id', 'head_id', 'applied_id', 'groups']) } },
  'POST /agent-proposals/:id/accept': { summary: 'Apply selected, revalidated changes on the reviewed head',
    body: obj({ head_id: id, groups: array(str) }, ['head_id', 'groups']),
    response: { 200: obj({ version: versionSchema }, ['version']) } },
};

export function registerReviews(app: FastifyInstance) {
  type Params = { Params: { id: string } };
  const path = '/api/v1/artifacts/:id/agent-protection';
  app.get<Params>(path, req => protection(requireUser(req), uuid(req.params.id)));
  app.put<Params>(path, req => {
    const result = update.safeParse(req.body);
    if (!result.success) throw invalid();
    return protection(requireUser(req), uuid(req.params.id), result.data);
  });
  app.get<Params>('/api/v1/agent-proposals/:id', req => proposal(requireUser(req), uuid(req.params.id)));
  app.post<Params>('/api/v1/agent-proposals/:id/accept', req => {
    const result = accept.safeParse(req.body);
    if (!result.success) throw invalid();
    return proposal(requireUser(req), uuid(req.params.id), result.data);
  });
}
