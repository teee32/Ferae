import { z } from 'zod';
import { transaction } from '../db.js';
import type { User } from '../types.js';
import { active, persona, scope } from './access.js';
import { writer } from './erase.js';
import { checkText } from './privacy.js';
import { agent, fields, id, invalid, itemPin, parse, type Retain } from './schema.js';
import { insertItem } from './write.js';

const pageSize = 50;
const agentInfo = agent.pick({name:true,role:true,template_key:true,template_version:true});
const portableItem = fields.omit({policy:true}).required();
const bundle = z.strictObject({
  format:z.literal('ferae.memory.v1'), project_id:id.nullable(), agent:agentInfo.nullable(),
  items:z.array(portableItem).max(pageSize),
});
export const cursor = z.strictObject({after:id.optional()});
export const exportInput = cursor.extend({agent_id:id.optional(),project_id:id.optional()});
export const exported = z.strictObject({bundle,next_after:id.nullable()});
export const importInput = z.strictObject({bundle,agent_id:id.optional()});
export const imported = z.strictObject({created:z.array(itemPin),duplicates:z.int().nonnegative()});
export const inventory = z.strictObject({items:z.array(itemPin),next_after:id.nullable()});

// An owner may have lost all access to a document or project. Return only
// opaque erasure handles, never a title, a source, a status, or a scope.
export async function ownership(user: User, raw: unknown) {
  const {after} = parse(cursor,raw);
  return transaction(async client => {
    await active(client,user);
    const {rows} = await client.query<{id:string;version:number}>(`SELECT id,version FROM memory_items
      WHERE workspace_id=$1 AND user_id=$2 AND deleted_at IS NULL AND ($3::uuid IS NULL OR id>$3)
      ORDER BY id LIMIT 101`,[user.workspace_id,user.id,after]);
    return {items:rows.slice(0,100),next_after:rows.length>100 ? rows[99].id : null};
  });
}

type Portable = z.infer<typeof portableItem>;
type Record = Omit<Portable,'expires_at'> & {id:string;expires_at:Date|null};
// Exports are editable data. No model consent, source-derived text,
// projection rights, execution grants or internal identity can travel.
export async function exportMemory(user: User, raw: unknown): Promise<z.infer<typeof exported>> {
  const {project_id,agent_id,after} = parse(exportInput,raw);
  return transaction(async client => {
    await scope(client,user,project_id,agent_id);
    let details = null;
    if (agent_id) {
      const {name,role,template_key,template_version} = await persona(client,user,agent_id);
      details = {name,role,template_key,template_version};
    }
    const { rows } = await client.query<Record>(`WITH held AS MATERIALIZED (
        SELECT id,content,category,slot,importance,expires_at FROM memory_items
        WHERE workspace_id=$1 AND user_id=$2 AND project_id IS NOT DISTINCT FROM $3::uuid
          AND agent_id IS NOT DISTINCT FROM $4::uuid AND ($5::uuid IS NULL OR id>$5)
          AND status='confirmed' AND policy<>'local' AND origin IN ('manual','import')
          AND source->>'kind'=origin AND (expires_at IS NULL OR expires_at>statement_timestamp())
        ORDER BY id LIMIT $6 FOR SHARE
      ) SELECT * FROM held WHERE expires_at IS NULL OR expires_at>clock_timestamp() ORDER BY id`,
    [user.workspace_id,user.id,project_id,agent_id,after,pageSize+1]);
    const items = rows.slice(0,pageSize).map(({content,category,slot,importance,expires_at}) => {
      checkText(content,slot);
      return {content,category,slot,importance,expires_at:expires_at?.toISOString() ?? null};
    });
    return {bundle:{format:'ferae.memory.v1',agent:details,project_id:project_id ?? null,items},
      next_after:rows.length>pageSize ? rows[pageSize-1].id : null};
  });
}

export async function importMemory(user: User, raw: unknown) {
  const {bundle,agent_id} = parse(importInput,raw);
  if (!!bundle.agent!==!!agent_id || !bundle.items.length) throw invalid();
  const project_id = bundle.project_id ?? undefined;
  if (bundle.agent) checkText(...Object.values(bundle.agent));
  return transaction(async client => {
    await writer(client,user);
    await scope(client,user,project_id,agent_id);
    const created = [];
    for (const entry of bundle.items) {
      const input:Retain = {...entry,project_id,agent_id,policy:'selected'};
      const pin = await insertItem(client,user,{input,origin:'import',source:{kind:'import'},confidence:30});
      if (pin) created.push(pin);
    }
    return {created,duplicates:bundle.items.length-created.length};
  });
}
