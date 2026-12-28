import { ApiError, jsonRequest, type Transport } from './api.js';
import type { ConversationInput, streams, WatchOptions } from './events.js';
import type { operations } from './generated-api.js';

type Body<K extends keyof operations> = operations[K] extends {
  requestBody: { content: { 'application/json': infer T } }
} ? T : never;
type Result<K extends keyof operations> = operations[K] extends {
  responses: { 200: { content: { 'application/json': infer T } } }
} ? T : never;
export type MemoryRequest = NonNullable<ConversationInput['memory']>;
export type MemoryPin = NonNullable<MemoryRequest['items']>[number];
export type MemorySettings = Result<'get_memory_settings'>;
export type MemoryAgent = Result<'get_memory_agents'>['items'][number];
export type MemoryItem = Result<'get_memory_items__id'>;
export type MemoryRemoval = Result<'delete_memory_items__id'>;
export type MemoryJob = Result<'get_memory_jobs__id'>;
export type MemoryUse = Result<'get_memory_uses__kind__targetId'>['items'][number];
export type MemoryBundle = Result<'post_memory_export'>['bundle'];
export type MemoryQuery = Body<'post_memory_search'>;
export type MemoryRecall = Body<'post_memory_recall'>;
export type MemoryTool = Body<'post_memory_tools'>;
export type MemoryToolResult = Result<'post_memory_tools'>;
export type MemoryChange = Body<'post_memory_tools_approve'>['request'];
export type MemoryReview = { request: MemoryChange; current: MemoryItem };
const targets = ['conversation','message','checkpoint','agent_job'] as const;
export type MemoryTarget = typeof targets[number];
type ProjectNote = Pick<MemoryItem,'id'|'version'|'sharing_version'>;
type TaskOptions = { key?: string; signal?: AbortSignal };
const pin = ({id,version}:MemoryPin): MemoryPin => ({id,version});
const uuid = (value:string) => {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) throw new ApiError(400,'invalid_id');
  return value.toLowerCase();
};
const item = (id:string) => '/items/' + uuid(id);
const agent = (id:string) => '/agents/' + uuid(id);
const job = (id:string) => '/jobs/' + uuid(id);
const expected = (value:MemoryPin) => ({expected_version:value.version});
const sharing = (value:ProjectNote) => {
  if (value.sharing_version == null) throw new ApiError(400,'invalid_memory');
  return {...expected(value),expected_sharing_version:value.sharing_version};
};
const root = '/api/v1/memory';

/** One session, no local store. A memory pin identifies the exact version
 * displayed when the person made a decision. Never retry a stale decision. */
export function memory(transport:Transport, {events}:ReturnType<typeof streams>) {
  function request<T>(path:string, method:string, body?:unknown, signal?:AbortSignal, key?:string) {
    transport.requireToken();
    const init = jsonRequest(method,body);
    const headers = new Headers(init.headers);
    if (key !== undefined) {
      if (!/^[\x21-\x7e]{1,200}$/.test(key)) throw new ApiError(400,'invalid_idempotency_key');
      headers.set('Idempotency-Key',key);
    }
    return transport.json<T>(root+path,{...init,headers,signal,cache:'no-store'});
  }
  const get = (id:string,signal?:AbortSignal) => request<MemoryItem>(item(id),'GET',undefined,signal);
  function tool<T extends MemoryTool>(input:T,signal?:AbortSignal) {
    return request<Extract<MemoryToolResult,{tool:T['tool']}>>('/tools','POST',input,signal);
  }
  async function* jobEvents(id:string,options:WatchOptions={}):AsyncGenerator<MemoryJob> {
    transport.requireToken();
    for await (const frame of events(root+job(id)+'/events',options)) {
      if (frame.type!=='memory_job') continue;
      const snapshot = frame.data as MemoryJob;
      if (typeof frame.id!=='string' || !/^[0-9]{1,19}$/u.test(frame.id) ||
          snapshot?.id!==id.toLowerCase() || snapshot.event_cursor!==frame.id ||
          !['queued','running','failed','succeeded','cancelled'].includes(snapshot.status))
        throw new ApiError(502,'invalid_snapshot');
      yield snapshot;
    }
  }
  function schedule(input:Body<'post_memory_jobs'>,options:TaskOptions={}) {
    return request<MemoryJob>('/jobs','POST',input,options.signal,options.key ?? crypto.randomUUID());
  }
  return {
    /** Safe for passing to project.ask, sendMessage, conversation and a private model node. */
    select(items:readonly MemoryPin[],agent_id?:string):MemoryRequest {
      return {mode:'selected',items:items.map(pin),...(agent_id ? {agent_id} : {})};
    },
    settings: (signal?:AbortSignal) => request<MemorySettings>('/settings','GET',undefined,signal),
    configure: (patch:Body<'patch_memory_settings'>,signal?:AbortSignal) =>
      request<MemorySettings>('/settings','PATCH',patch,signal),
    agents: (signal?:AbortSignal) => request<Result<'get_memory_agents'>>('/agents','GET',undefined,signal),
    createAgent: (input:Body<'post_memory_agents'>,signal?:AbortSignal) =>
      request<MemoryAgent>('/agents','POST',input,signal),
    updateAgent: (id:string,patch:Body<'patch_memory_agents__id'>,signal?:AbortSignal) =>
      request<MemoryAgent>(agent(id),'PATCH',patch,signal),
    deleteAgent: (value:MemoryPin,signal?:AbortSignal) =>
      request<Result<'delete_memory_agents__id'>>(agent(value.id),'DELETE',expected(value),signal),
    search: (query:MemoryQuery={},signal?:AbortSignal) => request<Result<'post_memory_search'>>('/search','POST',query,signal),
    stats: (query:MemoryQuery={},signal?:AbortSignal) => request<Result<'post_memory_stats'>>('/stats','POST',query,signal),
    recall: (query:MemoryRecall,signal?:AbortSignal) => request<Result<'post_memory_recall'>>('/recall','POST',query,signal),
    get,
    create: (input:Body<'post_memory_items'>,signal?:AbortSignal) =>
      request<MemoryItem>('/items','POST',input,signal),
    edit: (id:string,patch:Body<'patch_memory_items__id'>,signal?:AbortSignal) =>
      request<MemoryItem>(item(id),'PATCH',patch,signal),
    confirm: (value:MemoryPin,replace?:MemoryPin,signal?:AbortSignal) =>
      request<MemoryItem>(item(value.id)+'/review','POST',{action:'confirm',...expected(value),replace:replace && pin(replace)},signal),
    reject: (value:MemoryPin,signal?:AbortSignal) =>
      request<MemoryRemoval>(item(value.id)+'/review','POST',{action:'reject',...expected(value)},signal),
    forget: (value:MemoryPin,signal?:AbortSignal) =>
      request<MemoryRemoval>(item(value.id),'DELETE',expected(value),signal),
    versions: (id:string,before?:number,signal?:AbortSignal) =>
      request<Result<'get_memory_items__id_versions'>>(item(id)+'/versions'+(before===undefined ? '' : '?before='+encodeURIComponent(before)),
        'GET',undefined,signal),
    share: (value:ProjectNote,provider_revision_ids:readonly string[]=[],signal?:AbortSignal) =>
      request<MemoryItem>(item(value.id)+'/share','POST',{...sharing(value),action:'share',provider_revision_ids},signal),
    withdraw: (value:ProjectNote,signal?:AbortSignal) =>
      request<MemoryItem>(item(value.id)+'/share','POST',{...sharing(value),action:'withdraw'},signal),
    uses(kind:MemoryTarget,id:string,signal?:AbortSignal) {
      if (!targets.includes(kind)) throw new ApiError(400,'invalid_memory');
      return request<Result<'get_memory_uses__kind__targetId'>>('/uses/'+kind+'/'+uuid(id),'GET',undefined,signal);
    },
    index: (value:MemoryPin,provider_revision_id:string,signal?:AbortSignal) =>
      request<Result<'post_memory_items__id_index'>>(item(value.id)+'/index','POST',{...expected(value),provider_revision_id},signal),
    reflect: (id:string,signal?:AbortSignal) =>
      request<Result<'get_memory_items__id_reflect'>>(item(id)+'/reflect','GET',undefined,signal),
    experience: (input:Body<'post_memory_experience'>,signal?:AbortSignal) =>
      request<MemoryItem>('/experience','POST',input,signal),
    proposal: (value:MemoryPin,signal?:AbortSignal) =>
      request<Result<'post_memory_items__id_proposal'>>(item(value.id)+'/proposal','POST',expected(value),signal),
    jobs: (signal?:AbortSignal) => request<Result<'get_memory_jobs'>>('/jobs','GET',undefined,signal),
    job: (id:string,signal?:AbortSignal) => request<MemoryJob>(job(id),'GET',undefined,signal),
    cancelJob: (id:string,signal?:AbortSignal) => request<MemoryJob>(job(id)+'/cancel','POST',{},signal),
    schedule, jobEvents,
    organize: (options?:TaskOptions) => schedule({kind:'organize'},options),
    async waitForJob(id:string,options?:WatchOptions):Promise<MemoryJob> {
      for await (const status of jobEvents(id,options)) {
        if (['succeeded','failed','cancelled'].includes(status.status)) return status;
      }
      throw new ApiError(502,'missing_job_result');
    },
    ownership: (after?:string,signal?:AbortSignal) =>
      request<Result<'get_memory_ownership'>>('/ownership'+(after ? '?after='+uuid(after) : ''),'GET',undefined,signal),
    export: (input:Body<'post_memory_export'>={},signal?:AbortSignal) =>
      request<Result<'post_memory_export'>>('/export','POST',input,signal),
    import: (input:Body<'post_memory_import'>,signal?:AbortSignal) =>
      request<Result<'post_memory_import'>>('/import','POST',input,signal),
    tool,
    /** Host UI only. Never register this function with a model or plugin.
     * The decision is valid only for the displayed request and this session. */
    async approveTool(input:MemoryChange,review:(data:MemoryReview)=>boolean|Promise<boolean>,signal?:AbortSignal) {
      const active = transport.bind(signal);
      // The service canonicalizes UUIDs before returning a review pin. Keep
      // the caller's object intact and compare the same scope on both reads.
      const change = structuredClone(input);
      change.item.id = uuid(change.item.id);
      change.agent_id = uuid(change.agent_id);
      if (change.project_id !== undefined) change.project_id = uuid(change.project_id);
      const check = await tool(change,active);
      const current = await get(change.item.id,active);
      if (check.approval_required!==true || change.tool!==check.tool || check.item.id!==change.item.id ||
        check.item.version!==change.item.version || current.version!==change.item.version ||
        current.id!==change.item.id || current.agent_id!==change.agent_id || current.project_id!==(change.project_id ?? null))
        throw new ApiError(409,'memory_conflict');
      if (await review({current,request:structuredClone(change)})!==true) return null;
      active.throwIfAborted();
      return request<Result<'post_memory_tools_approve'>>('/tools/approve','POST',
        {request:change,settings_version:check.settings_version,approved:true},active);
    },
  };
}
