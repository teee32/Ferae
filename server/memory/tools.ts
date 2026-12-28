import { z } from 'zod';
import { transaction, type PoolClient } from '../db.js';
import type { User } from '../types.js';
import { preferences, scope } from './access.js';
import { erase, writer } from './erase.js';
import { reflect } from './organize.js';
import { checkText } from './privacy.js';
import { read } from './read.js';
import { category, conflict, fields, id, itemPin, missing, parse, reason, recall, stale, version } from './schema.js';
import { recallMemory } from './vectors.js';
import { editLocked, retainMemory } from './write.js';

const target = z.strictObject({agent_id:id,project_id:id.optional()});
const pinned = target.extend({item:itemPin});
const forget = pinned.extend({tool:z.literal('forget')});
const update = pinned.extend({tool:z.literal('update_memory'),content:fields.shape.content});
const change = z.discriminatedUnion('tool',[forget,update]);
export const toolInput = z.discriminatedUnion('tool',[
  target.extend({tool:z.literal('retain'),category,content:fields.shape.content}),
  target.extend({tool:z.literal('recall'),q:recall.shape.q,limit:recall.shape.limit,token_budget:recall.shape.token_budget}),
  pinned.extend({tool:z.literal('reflect')}), forget,update,
]);
export const toolResult = z.discriminatedUnion('tool',[
  z.strictObject({tool:z.literal('retain'),item:itemPin,status:z.literal('pending')}),
  z.strictObject({tool:z.literal('recall'),items:z.array(itemPin.extend({reason})),tokens:z.int().nonnegative()}),
  z.strictObject({tool:z.literal('reflect'),item:itemPin,occurrences:z.int().positive(),can_propose:z.boolean(),
    related:z.int().nonnegative(),conflicts:z.int().nonnegative()}),
  z.strictObject({tool:z.literal('forget'),item:itemPin,approval_required:z.literal(true),settings_version:version}),
  z.strictObject({tool:z.literal('update_memory'),item:itemPin,approval_required:z.literal(true),settings_version:version}),
]);
export const approval = z.strictObject({request:change,settings_version:version,approved:z.literal(true)});
export const decision = z.strictObject({item:itemPin,status:z.enum(['confirmed','pending','forgotten'])});

type Pin = z.infer<typeof pinned>;
async function inspect(client: PoolClient, user: User, input: Pin, write: boolean) {
  await scope(client,user,input.project_id,input.agent_id);
  const settings = await preferences(user,client,true);
  if (!settings.enabled) throw stale();
  const {row} = await read(client,user,input.item.id,write ? 'write' : 'read',true);
  if (row.agent_id!==input.agent_id || row.project_id!==(input.project_id ?? null)
      || row.expired || row.status!=='confirmed' || row.policy==='local') throw missing();
  if (row.version!==input.item.version) throw conflict();
  return {row,settings};
}

// Only the signed-in host has a session. The tool payload never contains
// session credentials, memory bodies, grant handles or a general API path.
// Retrieval returns references: a later model call must pass its own checks.
export async function invokeTool(user: User, raw: unknown): Promise<z.infer<typeof toolResult>> {
  const input = parse(toolInput,raw);
  if (input.tool==='retain') {
    const {tool,...candidate} = input;
    const {id,version} = await retainMemory(user,candidate,true);
    return {tool,item:{id,version},status:'pending'};
  }
  if (input.tool==='recall') {
    const {tool,...query} = input;
    const result = await recallMemory(user,query);
    return {tool,tokens:result.tokens,items:result.items.map(({item:{id,version},reason}) => ({id,version,reason}))};
  }
  return transaction(async client => {
    const {settings} = await inspect(client,user,input,false);
    const {item,tool} = input;
    if (tool==='reflect') {
      const info = await reflect(user,client,item.id);
      return {tool,item,occurrences:info.item.occurrences,can_propose:info.can_propose,
        related:info.linked.filter(l=>l.relation!=='conflict').length,
        conflicts:info.linked.filter(l=>l.relation==='conflict').length};
    }
    if (input.tool==='update_memory') checkText(input.content);
    return {tool,item,approval_required:true,settings_version:settings.version};
  });
}

// This is a separate owner action, never a tool. A trusted client displays
// the exact request, current item and scope before asking for confirmation.
// Repeat all checks under lock. No approval token or delegated right exists.
export async function approveChange(user: User, raw: unknown) {
  const {request,settings_version} = parse(approval,raw);
  return transaction(async client => {
    await writer(client,user);
    const {row,settings} = await inspect(client,user,request,true);
    if (settings.version!==settings_version) throw conflict();
    if (request.tool==='forget') {
      const [removed] = await erase(client,user,[row.id],'forgotten');
      return {item:{id:removed.id,version:removed.version},status:removed.status};
    }
    const updated = await editLocked(client,user,row,{content:request.content,policy:'selected'});
    return {item:{id:updated.id,version:updated.version},status:updated.status};
  });
}
