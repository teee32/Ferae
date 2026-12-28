import type { PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { checkReferences, lockReferences, referenceDeadline } from '../knowledge/references.js';
import { matchesInputs, promptInputs, type Dependency } from '../research/conversation-sources.js';
import { readableInputs } from '../research/input-access.js';
import { digest } from '../research/text.js';
import type { ResearchJob, SourceBlock } from '../research/types.js';
import type { FilePin } from '../research/workflows/files.js';
import type { User } from '../types.js';
import { missing, type Retain, type Source } from './schema.js';

export type SourceRef = { source: Source; project_id: string | null };
type BlockId = Extract<NonNullable<Retain['source']>, {kind:'block'}>;
async function blockSource(client: PoolClient, user: User, projectId: string, input: BlockId, lock: boolean) {
  const current = new Set([input.revision_id]);
  if (!await readableInputs(client, user, projectId, [input], false, current, lock)) throw missing();
  const { rows: [block] } = await client.query<SourceBlock & { source_fingerprint: string; content_hash: string }>(`
    SELECT b.id,b.document_id,b.revision_id,b.text,b.heading,b.locator,b.content_hash,i.fingerprint AS source_fingerprint
    FROM source_blocks b JOIN document_indexes i ON i.revision_id=b.revision_id
    WHERE b.id=$1 AND b.document_id=$2 AND b.revision_id=$3 ${lock ? 'FOR SHARE OF b,i' : ''}`,
  [input.source_block_id, input.document_id, input.revision_id]);
  if (!block || block.content_hash !== digest(block.text)) throw missing();
  return { kind: 'block' as const, ...promptInputs([block])[0], content_hash: block.content_hash,
    source_fingerprint: block.source_fingerprint };
}

async function turnSource(client: PoolClient, user: User, projectId: string | null, source: Extract<Source,{kind:'conversation'|'message'}>, lock: boolean) {
  const sql = source.kind === 'conversation'
    ? `SELECT input_dependencies AS deps FROM research_conversations
         WHERE id=$1 AND user_id=$2 AND context_project_id IS NOT DISTINCT FROM $3::uuid
           AND project_id IS NOT DISTINCT FROM $3::uuid`
    : `SELECT m.evidence_dependencies AS deps FROM research_messages m JOIN research_threads t ON t.id=m.thread_id
         WHERE m.id=$1 AND t.user_id=$2 AND t.project_id=$3 AND m.status='succeeded' AND m.role='assistant'`;
  const { rows } = await client.query<{ deps: Dependency[] | null }>(sql + (!lock ? '' : source.kind === 'message' ? ' FOR SHARE OF m' : ' FOR SHARE'), [source.id, user.id, projectId]);
  const inputs = rows[0]?.deps;
  if (!inputs?.length || !await readableInputs(client, user, projectId ?? undefined, inputs, false,
    new Set(inputs.map(s => s.revision_id)), lock)) return false;
  const blocks = await client.query<SourceBlock>(`SELECT id,document_id,revision_id,text,heading,locator FROM source_blocks
    WHERE id=ANY($1) ORDER BY id ${lock ? 'FOR SHARE' : ''}`, [inputs.map(s => s.source_block_id)]);
  return inputs.every(matchesInputs(blocks.rows));
}

async function knowledgeCurrent(client: PoolClient, user: User, projectId: string, source: Extract<Source,{kind:'knowledge'}>, lock: boolean) {
  const { entry_id, version, content_hash } = source;
  const ref = { id: entry_id, project_id: projectId, kind: 'research_task' as const, payload: { knowledge: [{ entry_id, version, content_hash }] } };
  if (lock) await lockReferences(ref, { client, user, projectId });
  else await checkReferences(ref, client, true);
}

export async function pinSource(client: PoolClient, user: User, projectId: string | undefined, input: Retain['source']): Promise<Source> {
  if (!input) return { kind: 'manual' };
  if (!projectId) throw missing();
  if (input.kind === 'block') return blockSource(client, user, projectId, input, true);
  await knowledgeCurrent(client, user, projectId, input, true);
  return input;
}

// Only the terminal fact and a fixed, reviewed method/error vocabulary may
// leave the task ledger. Never select goals, arguments, tool output or result.
export type Outcome = Extract<Source,{kind:'outcome'}>;
export type Terminal = Pick<ResearchJob, 'id'|'project_id'|'kind'|'document_id'|'revision_id'|'payload'|'status'>
  & { event_cursor: string; error_code: string | null };
export async function terminalJobs(client: PoolClient, user: User, projectId: string, ids: string[], lock: boolean) {
  const { rows } = await client.query<Terminal>(`SELECT j.id,j.project_id,j.kind,j.document_id,j.revision_id,j.status,
    j.event_cursor::text,j.error_code,
    jsonb_strip_nulls(jsonb_build_object('files',j.payload->'files','knowledge',j.payload->'knowledge',
      'source_fingerprint',j.payload->'source_fingerprint')) AS payload
    FROM research_jobs j WHERE j.id=ANY($1) AND j.project_id=$2 AND j.user_id=$3 AND j.workspace_id=$4
      AND j.kind IN ('research_task','workflow','external_run','agent_task') AND j.status IN ('succeeded','failed')
      AND NOT j.cancel_requested AND j.parent_workflow_id IS NULL
      AND (j.kind<>'agent_task' OR (j.progress->>'private_memory' IS DISTINCT FROM 'true'
        AND EXISTS(SELECT FROM agent_tasks t WHERE t.job_id=j.id AND t.spec#>>'{memory,mode}' IS DISTINCT FROM 'off'
          AND NOT (t.spec ?| ARRAY['document_ids','source_blocks','input_version_ids','handoff','edit_version_id','mcp','skill'])
          AND coalesce(jsonb_array_length(t.spec->'share_from'),0)=0)
        AND NOT EXISTS(SELECT FROM memory_uses u WHERE u.user_id=j.user_id AND u.target_kind='agent_job' AND u.target_id=j.id)))
    ORDER BY j.id ${lock ? 'FOR SHARE OF j' : ''}`, [ids, projectId, user.id, user.workspace_id]);
  return rows;
}

async function taskSources(client: PoolClient, user: User, projectId: string, job: Terminal, lock: boolean) {
  const files: FilePin[] = Object.values((job.payload.files ?? {}) as Record<string, FilePin>);
  const docs: {document_id:string;revision_id:string;hash?:string}[] = [...files.map(({ document_id, revision_id, hash }) => ({document_id,revision_id,hash}))];
  if (job.document_id && job.revision_id) docs.push({ document_id: job.document_id, revision_id: job.revision_id, hash: undefined });
  if (docs.length && !await readableInputs(client, user, projectId, docs, false, new Set(docs.map(d => d.revision_id)), lock)) return false;
  const indexes = files.filter(f => f.index).map(f => [f.revision_id, f.index]);
  if (job.revision_id && typeof job.payload.source_fingerprint === 'string') indexes.push([job.revision_id, job.payload.source_fingerprint]);
  if (indexes.length) {
    const { rows } = await client.query<{revision_id: string;fingerprint: string}>(`SELECT revision_id,fingerprint FROM document_indexes
      WHERE revision_id=ANY($1) ORDER BY revision_id ${lock ? 'FOR SHARE' : ''}`, [indexes.map(i => i[0])]);
    if (!indexes.every(([id, hash]) => rows.some(r => r.revision_id === id && r.fingerprint === hash))) return false;
  }
  if (job.kind === 'workflow' || (job.kind === 'research_task' && job.payload.knowledge)) {
    if (lock) await lockReferences(job, { client, user, projectId });
    else await checkReferences(job, client, true);
  }
  return true;
}

/** Mandatory before ranking and again under locks before sending or
 * publishing. Read-only snapshots use the same predicates without row locks. */
export async function validSource(client: PoolClient, user: User, ref: SourceRef, lock: boolean) {
  const { source, project_id: projectId } = ref;
  try {
    switch (source.kind) {
      case 'manual': case 'import': case 'agent': return true;
      case 'conversation': case 'message': return await turnSource(client, user, projectId, source, lock);
      case 'knowledge':
        if (!projectId) return false;
        await knowledgeCurrent(client, user, projectId, source, lock);
        return true;
      case 'block': {
        if (!projectId) return false;
        const actual = await blockSource(client, user, projectId, source, lock);
        return actual.source_fingerprint === source.source_fingerprint && actual.content_hash === source.content_hash
          && actual.fingerprint === source.fingerprint;
      }
      case 'outcome': {
        if (!projectId || !source.job_ids.length || source.job_ids.length !== source.cursors.length) return false;
        const jobs = await terminalJobs(client, user, projectId, source.job_ids, lock);
        if (jobs.length !== source.job_ids.length) return false;
        for (const job of jobs) {
          if (job.status !== source.result || job.kind !== source.task || job.event_cursor !== source.cursors[source.job_ids.indexOf(job.id)]
            || !await taskSources(client, user, projectId, job, lock)) return false;
        }
        return true;
      }
      default: return false;
    }
  } catch (error) {
    if (error instanceof HttpError && [403,404,409].includes(error.statusCode)) return false;
    throw error;
  }
}

// The source locks exclude edits. They cannot stop time advancing while
// another selected item, execution grant or output row waits on a writer.
export async function sourceDeadlines(client: PoolClient, ref: SourceRef): Promise<string[]> {
  const {source,project_id} = ref;
  if (source.kind==='knowledge') {
    const {rows} = await client.query<{deadline:string}>(`SELECT expires_at::text AS deadline
      FROM knowledge_revisions WHERE entry_id=$1 AND version=$2 AND expires_at IS NOT NULL`,
    [source.entry_id,source.version]);
    return rows.map(row=>row.deadline);
  }
  if (source.kind!=='outcome' || !['research_task','workflow'].includes(source.task)) return [];
  const {rows} = await client.query<Pick<Terminal,'id'|'kind'|'payload'>>(`SELECT id,kind,
    jsonb_build_object('knowledge',payload->'knowledge') AS payload FROM research_jobs WHERE id=ANY($1)`,[source.job_ids]);
  const times = [];
  for (const job of rows) {
    if (job.kind==='research_task' && !job.payload.knowledge) continue;
    const time = await referenceDeadline(client,{...job,project_id});
    if (time) times.push(time);
  }
  return times;
}

type Expiring = SourceRef & {id:string;expires_at:string|Date|null};
export async function deadlines(client: PoolClient, items: Expiring[]) {
  const times: {id:string;time:string;source:boolean}[] = [];
  for (const item of items) {
    if (item.expires_at) times.push({id:item.id,source:false,
      time:typeof item.expires_at==='string' ? item.expires_at : item.expires_at.toISOString()});
    for (const time of await sourceDeadlines(client,item)) times.push({id:item.id,time,source:true});
  }
  return times;
}

export async function expiredAtReturn(client: PoolClient, items: Expiring[]) {
  const times = await deadlines(client,items);
  if (!times.length) return new Map<string,boolean>();
  const {rows} = await client.query<{id:string;source:boolean}>(`SELECT id,bool_or(source) AS source
    FROM jsonb_to_recordset($1) t(id uuid,time timestamptz,source boolean)
    WHERE time<=clock_timestamp() GROUP BY id`,[JSON.stringify(times)]);
  return new Map(rows.map(r=>[r.id,r.source]));
}
