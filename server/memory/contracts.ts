import { z } from 'zod';
import type { ContractMap, Operation } from '../api-schema.js';
import { experienceInput, methodProposal } from './experience.js';
import { job, start } from './jobs.js';
import { cursor, exported, exportInput, imported, importInput, inventory } from './portable.js';
import { approval, decision, toolInput, toolResult } from './tools.js';
import * as m from './schema.js';

const schema = (s: z.ZodType) => z.toJSONSchema(s, { target:'openapi-3.0' });
const list = (s: z.ZodType) => z.strictObject({items:z.array(s)});
const page = (s: z.ZodType) => list(s).extend({has_more:z.boolean()});
const count = z.int().nonnegative();
const stats = z.strictObject({total:count,confirmed:count,pending:count,expired:count,indexed:count,uses:count});
const agentRemoved = z.strictObject({id:m.id,version:m.version,forgotten:count});
const response = (result: z.ZodType, status = 200) => ({[status]:schema(result)});
const write = (summary: string, body:z.ZodType, result:z.ZodType, status = 200):Operation =>
  ({ summary,body:schema(body),response:response(result,status) });

export const memoryContracts: ContractMap = {
  'GET /memory/ownership': {
    summary:'List up to 100 private erasure handles, including lost sources. No content or scope.',
    querystring:schema(cursor),response:response(inventory),
  },
  'POST /memory/export': write('Export up to 50 approved private notes in one exact scope, without dependent sources or permissions.',
    exportInput,exported),
  'POST /memory/import': write('Import one private page as pending, selected-only candidates. Agent bundles require a destination identity.',
    importInput,imported),
  'POST /memory/tools': write('Run one bounded host tool. Recall yields references. Changes to existing items require owner review.',
    toolInput,toolResult),
  'POST /memory/tools/approve': write('Owner action only. Apply one exact reviewed change under current scope and version checks.',
    approval,decision),
  'GET /memory/jobs': { summary:'List up to 50 recent private maintenance jobs.',response:response(list(job)) },
  'POST /memory/jobs': {
    ...write('Organize a batch of up to 32 changes or explicitly authorize one embedding batch of up to 16 items.',start,job,202),
    headers:schema(z.object({'idempotency-key':z.string().min(1).max(200)})),
  },
  'GET /memory/jobs/:id': {summary:'Read one job snapshot without its private input or grant.',response:response(job)},
  'POST /memory/jobs/:id/cancel': write('Fence the current lease against late publication.',z.strictObject({}),job),
  'GET /memory/jobs/:id/events': {
    summary:'Subscribe to memory_job snapshots, complete and error events. Terminal snapshots always replay.',
    headers:schema(z.object({'last-event-id':z.string().optional()})),querystring:schema(z.object({cursor:z.string().optional()})),
    produces:['text/event-stream'],response:response(z.string()),
  },
  'POST /memory/experience': write('Propose a method or lesson from a specific terminal event.',experienceInput,m.item),
  'GET /memory/items/:id/reflect': {
    summary:'Inspect conflicts and relationships. No inference or provider call.',
    response:response(z.strictObject({item:m.item,can_propose:z.boolean(),
      linked:z.array(m.itemPin.extend({relation:z.enum(['conflict','similar','related'])}))})),
  },
  'POST /memory/items/:id/proposal': write('Prepare an inert skill checklist and an optional, parameterized workflow draft.',
    m.expected,methodProposal),
  'GET /memory/settings': {
    summary:'Read personal memory settings. Version zero is disabled and has no provider destinations.',
    response:response(m.settings),
  },
  'PATCH /memory/settings': write('Patch settings at expected_version. Destinations do not grant model execution.',
    m.configure,m.settings),
  'GET /memory/agents': { summary:'List personal, stable agent identities.',response:response(list(m.agent)) },
  'POST /memory/agents': write('Create an identity. copy_from copies metadata only.',m.createAgent,m.agent,201),
  'PATCH /memory/agents/:id': write('Rename or upgrade a persona while preserving its identity.',m.editAgent,m.agent),
  'DELETE /memory/agents/:id': write('Remove a persona and forget all memories belonging to it.',m.expected,agentRemoved),
  'POST /memory/recall': write('Preview the bounded selection. Semantic and hybrid require an explicitly allowed embedding revision.',m.recall,m.reflected),
  'POST /memory/items/:id/index': write('Explicitly embed a confirmed automatic item using this revision and its active execution grant.',
    m.indexItem,z.strictObject({id:m.id,version:m.version,space_id:m.id,dimensions:z.int().positive()})),
  'POST /memory/search': write('Page one exact private scope, or explicitly shared records of one project. No model call.',m.search,page(m.item)),
  'POST /memory/stats': write('Count only authorized records of one scope, independent of pagination.',m.search,stats),
  'POST /memory/items': write('Retain one item. Review pending candidates separately, including conflicts and source notes.',m.retain,m.item,201),
  'GET /memory/items/:id': { summary:'Read current content and provenance if all sources are still visible.',response:response(m.item) },
  'PATCH /memory/items/:id': write('Correct an item. This retires its former share and embedding.',m.edit,m.item),
  'DELETE /memory/items/:id': write('Forget current and historical content and invalidate dependent outputs.',m.expected,m.removal),
  'POST /memory/items/:id/review': write('Confirm or reject one candidate. A competing slot requires replace with the previous ID and version.',
    m.review,z.union([m.item,m.removal])),
  'POST /memory/items/:id/share': write('Publish or withdraw one confirmed manual project memory. Requires current version.',m.share,m.item),
  'GET /memory/items/:id/versions': {
    summary:'List up to 50 prior and current versions, newest first. Only available to the original owner.',
    querystring:schema(z.strictObject({before:m.version.optional()})),response:response(page(m.versionView)),
  },
  'GET /memory/uses/:kind/:targetId': {
    summary:'Read private usage receipts without raw content. Use conversation, message, checkpoint or agent_job.',
    response:response(list(m.usage)),
  },
};
