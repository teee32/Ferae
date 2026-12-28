import { z } from 'zod';
import { lockInteractiveGrant, resolveProvider } from '../credentials/runtime.js';
import { db, transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { WorkAvailable } from '../research/availability.js';
import { canonicalJson, digest } from '../research/text.js';
import type { User } from '../types.js';
import { preferences } from './access.js';
import { writer } from './erase.js';
import { conflict, id, invalid, itemPin, parse, stale, timestamp, version } from './schema.js';
import { indexPlan, type IndexPlan } from './vectors.js';

export const available = new WorkAvailable();
const count = z.int().nonnegative();
export const progress = z.strictObject({ processed:count,candidates:count,merged:count,linked:count,retired:count,indexed:count });
export type Progress = z.infer<typeof progress>;
export const start = z.discriminatedUnion('kind',[
  z.strictObject({kind:z.literal('organize')}),
  z.strictObject({kind:z.literal('index'),items:z.array(itemPin).min(1).max(16),provider_revision_id:id,grant_id:id}),
]);
export const job = z.strictObject({
  id,kind:z.enum(['organize','index']),status:z.enum(['queued','running','succeeded','failed','cancelled']),
  event_cursor:z.string().regex(/^[0-9]+$/),progress,attempts:count,automatic:z.boolean(),
  error_code:z.string().nullable(),created_at:timestamp,updated_at:timestamp,settings_version:version,
});
export type PublicJob = z.infer<typeof job>;
export type Claim = PublicJob & { user_id:string;workspace_id:string;plan:IndexPlan|null;grant_id:string|null;lease_owner:string };
const cols = 'id,kind,status,event_cursor::text,progress,attempts,automatic,error_code,created_at,updated_at,settings_version';
const notFound = () => new HttpError(404,'memory_job_not_found','没有可见的整理任务');

export async function jobById(user: User, jobId: string) {
  const { rows } = await db.query<PublicJob>(`SELECT ${cols} FROM memory_jobs WHERE user_id=$1 AND workspace_id=$2 AND id=$3`,
    [user.id,user.workspace_id,jobId]);
  if (!rows.length) throw notFound();
  return rows[0];
}
export async function jobs(user: User) {
  return {items:(await db.query<PublicJob>(`SELECT ${cols} FROM memory_jobs WHERE user_id=$1 AND workspace_id=$2
    ORDER BY created_at DESC,id LIMIT 50`,[user.id,user.workspace_id])).rows};
}
export async function observed(observers: {id:string;session:string}[]) {
  const { rows } = await db.query<PublicJob & { session:string }>(`SELECT v.session_id AS session,j.* FROM
    unnest($1::uuid[],$2::uuid[]) v(session_id,job_id)
    JOIN sessions s ON s.id=v.session_id AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
    JOIN users a ON a.id=s.user_id AND a.active
    JOIN LATERAL (SELECT ${cols} FROM memory_jobs WHERE id=v.job_id AND user_id=a.id AND workspace_id=a.workspace_id) j ON true`,
  [observers.map(o => o.session),observers.map(o => o.id)]);
  return new Map(rows.map(({ session,...row }) => [session+':'+row.id,row]));
}

export async function schedule(user: User, body: unknown, requestKey: unknown) {
  const input = parse(start,body);
  if (typeof requestKey!=='string' || !/^[\x21-\x7e]{1,200}$/u.test(requestKey)) throw invalid();
  const key = digest(requestKey);
  const hash = digest(canonicalJson(input));
  const replay = async (client: PoolClient) => {
    const { rows:[row] } = await client.query<PublicJob & {input_hash:string}>(`SELECT ${cols},input_hash FROM memory_jobs
      WHERE user_id=$1 AND workspace_id=$2 AND request_key=$3`,[user.id,user.workspace_id,key]);
    if (!row) return;
    const {input_hash,...result} = row;
    if (input_hash!==hash) throw new HttpError(409,'idempotency_conflict','同一整理请求键已用于不同输入');
    return result;
  };
  let plan: IndexPlan | undefined;
  let provider;
  if (input.kind === 'index') {
    const prior = await transaction(replay);
    if (prior) return prior;
    plan = await transaction(client => indexPlan(client,user,input.items,input.provider_revision_id));
    provider = await resolveProvider(user.id, {purpose:'embedding',provider_id:plan.target.provider,revision_id:plan.target.revision,
      project_id:plan.target.project,grant_id:input.grant_id});
  }
  const authorized = provider;
  const result = await transaction(async client => {
    await writer(client,user);
    const prior = await replay(client);
    if (prior) return prior;
    const config = await preferences(user,client,true);
    if (!config.enabled) throw stale();
    if (input.kind==='index') {
      if (plan?.target.version!==config.version) throw conflict();
      plan = await indexPlan(client,user,input.items,input.provider_revision_id);
      await lockInteractiveGrant(client,user.workspace_id,authorized!);
    }
    if ((await client.query(`SELECT FROM memory_jobs WHERE user_id=$1 AND status IN ('queued','running') LIMIT 1 OFFSET 7`,[user.id])).rowCount)
      throw new HttpError(429,'memory_queue_full','请先等待已提交的整理任务完成');
    const { rows } = await client.query<PublicJob>(`INSERT INTO memory_jobs
      (user_id,workspace_id,settings_version,kind,request_key,input_hash,plan,grant_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING ${cols}`,
    [user.id,user.workspace_id,config.version,input.kind,key,hash,plan,authorized?.grant_id]);
    if (!rows.length) throw new HttpError(409,'memory_job_active','已有进行中的整理任务，请查询任务列表');
    return rows[0];
  });
  available.notify();
  return result;
}

export async function cancel(user: User, jobId: string) {
  const { rows } = await db.query<PublicJob>(`UPDATE memory_jobs SET status='cancelled',lease_owner=NULL,lease_until=NULL,
    updated_at=clock_timestamp(),event_cursor=event_cursor+1 WHERE user_id=$1 AND workspace_id=$2 AND id=$3
    AND status IN ('queued','running') RETURNING ${cols}`,[user.id,user.workspace_id,jobId]);
  return rows[0] ?? jobById(user,jobId);
}
