import { z } from 'zod';
import { transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { portable, specFor, validate, create, type Step } from '../research/workflows/definition.js';
import { extract } from '../research/workflows/store.js';
import type { User } from '../types.js';
import { preferences, scope } from './access.js';
import { writer } from './erase.js';
import { failures, methods, statement, tasks } from './outcomes.js';
import { read, view } from './read.js';
import { conflict, id, parse, stale, type Item } from './schema.js';
import { terminalJobs, validSource, type Outcome, type Terminal } from './sources.js';
import { insertItem, rememberVersion } from './write.js';

export const experienceInput = z.strictObject({
  project_id: id, job_id: id, event_cursor: z.string().regex(/^[1-9][0-9]{0,18}$/), agent_id: id.optional(),
});
export const methodProposal = z.strictObject({
  item_id:id, version:z.int().positive(), project_id:id, workflow:create.nullable(),
  skill_draft:z.strictObject({ name:z.string(), description:z.string(), checklist:z.array(z.string()) }),
});

async function describe(client: PoolClient, job: Terminal): Promise<Outcome | null> {
  if (job.status !== 'succeeded' && job.status !== 'failed') return null;
  if (job.status === 'failed' && !failures.has(job.error_code ?? '')) return null;
  const { rows } = await client.query<{tool:string}>(`SELECT tool FROM task_steps WHERE job_id=$1 AND kind='tool'
    AND status='succeeded' AND NOT pins ? 'installation_id' AND tool IN ('csv.read','csv.select','chart.plot','library.search')
    ORDER BY seq,attempt LIMIT 24`,[job.id]);
  const tools = rows.map(r => r.tool);
  let method = 'workflow';
  if (tools.join(',') === 'csv.read,csv.select,chart.plot') method = 'csv';
  else if (tools.includes('library.search')) method = 'search';
  else if (tools.includes('csv.read')) method = 'read';
  else if (job.kind === 'external_run') method = 'compute';
  else if (job.kind === 'agent_task') method = 'agent';
  else if (job.kind === 'research_task' && job.status === 'succeeded') return null;
  return { kind:'outcome', task:job.kind as Outcome['task'], result:job.status, method,
    reason:job.status === 'failed' ? job.error_code! : 'completed', job_ids:[job.id], cursors:[job.event_cursor] };
}

export type Activity = z.infer<typeof experienceInput>;
/** Called within the actor's short writer transaction. Claim the terminal
 * event and the derived candidate atomically. Keep a source tombstone even
 * when every version of the candidate is later erased. */
export async function learn(client: PoolClient, user: User, event: Activity) {
  const { project_id,job_id,event_cursor } = event;
  const prior = await client.query<{item_id:string}>(`SELECT item_id FROM memory_task_sources
    WHERE user_id=$1 AND job_id=$2 AND event_cursor::text=$3`,[user.id,job_id,event_cursor]);
  if (prior.rowCount) return null;
  const [job] = await terminalJobs(client,user,project_id,[job_id],true);
  if (!job || job.event_cursor!==event_cursor) return null;
  let agent_id = event.agent_id;
  if (job.kind === 'agent_task') {
    const meta = (await client.query<{agent:string|null}>(`SELECT spec#>>'{memory,agent_id}' AS agent
      FROM agent_tasks WHERE job_id=$1 FOR SHARE`,[job.id])).rows[0];
    if (!meta || (meta.agent && agent_id && agent_id!==meta.agent)) return null;
    agent_id = meta.agent ?? agent_id;
  }
  await scope(client,user,project_id,agent_id);
  const source = await describe(client,job);
  if (!source || !await validSource(client,user,{source,project_id},true)) return null;
  const content = statement(source);
  const priorGroup = (await client.query<{id:string;source:Outcome}>(`SELECT id,source FROM memory_items
    WHERE user_id=$1 AND workspace_id=$2 AND project_id=$3 AND agent_id IS NOT DISTINCT FROM $4::uuid
      AND origin='outcome' AND status='pending' AND content=$5 AND source->>'method'=$6
      AND source->>'task'=$7 AND source->>'reason'=$8 AND occurrences<16 AND version=occurrences
    ORDER BY id LIMIT 1 FOR UPDATE`, [user.id,user.workspace_id,project_id,agent_id,content,source.method,source.task,source.reason])).rows[0];
  let itemId: string;
  if (priorGroup) {
    if (!await validSource(client,user,{source:priorGroup.source,project_id},true)) return null;
    const merged: Outcome = { ...source, job_ids:[...priorGroup.source.job_ids,job_id], cursors:[...priorGroup.source.cursors,event_cursor] };
    itemId = priorGroup.id;
    await client.query(`UPDATE memory_items SET version=version+1,source=$2,occurrences=occurrences+1,
      updated_at=clock_timestamp() WHERE id=$1`, [itemId,merged]);
    await rememberVersion(client,itemId);
  } else {
    const added = await insertItem(client,user,{ input:{project_id,agent_id,category:source.result==='failed'?'lesson':'method',
      content, importance:3},source,origin:'outcome',confidence:70 });
    if (!added) return null;
    itemId = added.id;
  }
  await client.query(`INSERT INTO memory_task_sources(user_id,job_id,event_cursor,item_id) VALUES($1,$2,$3,$4)`,
    [user.id,job_id,event_cursor,itemId]);
  return {id:itemId,merged:!!priorGroup};
}

export async function rememberTask(user: User, raw: unknown) {
  const event = parse(experienceInput, raw);
  return transaction(async client => {
    await writer(client,user);
    if (!(await preferences(user,client,true)).enabled) throw stale();
    await scope(client,user,event.project_id,event.agent_id);
    const saved = await learn(client,user,event);
    if (!saved) throw new HttpError(409,'memory_outcome_unavailable','该回执不存在、不可提炼或已处理');
    return view(client,user,await read(client,user,saved.id));
  });
}

function eligible(item: Item) {
  if (!item.project_id || item.status !== 'confirmed' || item.expired || item.source.kind !== 'outcome'
    || item.source.result !== 'succeeded' || item.occurrences<2) throw stale();
  return item.source;
}

export async function proposal(user: User, itemId: string, version: number) {
  async function confirmed() {
    return transaction(async client => {
      const item = await view(client,user,await read(client,user,itemId,'read',true));
      if (item.version!==version) throw conflict();
      const src = eligible(item);
      return { src, project_id:item.project_id! };
    });
  }
  const { src, project_id } = await confirmed();
  const source_job_id = src.job_ids.at(-1)!;
  let workflow: z.infer<typeof create> | null = null;
  if (['search','csv','read'].includes(src.method)) {
    // The original ledger supplies step identity. Rebind all literal inputs,
    // including bounded chart settings. Never carry old names or private text.
    const draft = await extract(user,project_id,source_job_id);
    const steps = portable(draft.steps).map(step => {
      const inputs: Step['inputs'] = {};
      for (const [key,value] of Object.entries(step.inputs)) {
        inputs[key] = 'from' in value ? value : {parameter:step.id+'_'+key};
      }
      return {...step,inputs,description:specFor(step).title};
    });
    validate(steps,draft.steps);
    workflow = { source_job_id,steps,name:tasks[src.task]+'复核' };
  }
  await confirmed();
  return { item_id:itemId,version,project_id,workflow,skill_draft:{
    name:'review-'+src.method, description:methods.get(src.method)!,
    checklist:['确认当前资料、版本、参数和授权范围','核对每个步骤的实际输出','回查原文或产物后再接受结论'],
  } };
}
