import { EditSession, readEditContext } from '../edits/tools.js';
import { SkillProvider, checkPin } from '../plugins/skills.js';
import { RemoteProvider, resolveRemote } from '../plugins/remote.js';
import { schemaMatches } from '../plugins/schema.js';
import { z } from 'zod';
import { db } from '../db.js';
import { HttpError } from '../errors.js';
import type { User } from '../types.js';
import type { ToolCall } from '../credentials/tool-model.js';
import type { PinnedTool, TaskInput } from './task-input.js';
import { TaskLedger, taskError } from './task-ledger.js';
import { canonicalJson } from './text.js';
import { search } from './search.js';
import type { ResearchJob, SourceBlock, WorkerContext } from './types.js';

export interface ToolResult {
  blocks?:SourceBlock[];
  text?:string;
  staged?:boolean;
  saved?:boolean;
  truncated?:boolean;
  error?:string;
}
export interface ToolProvider {
  call(tool:PinnedTool,args:Record<string,unknown>,signal:AbortSignal):Promise<ToolResult>;
}

export class CoreProvider implements ToolProvider {
  readonly scratch = new Map<string,string>();
  constructor(private user:User, private job:ResearchJob) {}
  readonly edits = new EditSession();

  async call({tool}:PinnedTool,args:Record<string,string>,signal:AbortSignal):Promise<ToolResult> {
    const {job,user} = this;
    switch (tool) {
      case 'library.search': {
        const hits = await search(user,{q:args.query,document_id:job.document_id!,revision_ids:[job.revision_id!],
          project_id:job.project_id ?? undefined,include_archived:true,annotations:false,mode:'fulltext',query_mode:'question',limit:6,signal});
        const blocks:SourceBlock[] = [];
        for (const {id,document_id,revision_id,ordinal,text,heading,locator,content_hash} of hits) {
          const block = {id,document_id,revision_id,ordinal,text,heading,locator,content_hash};
          if (Buffer.byteLength(JSON.stringify([...blocks,block])) > 60000) return {blocks,truncated:true};
          blocks.push(block);
        }
        return {blocks};
      }
      case 'library.read': {
        const blocks = (await db.query<SourceBlock>(`SELECT id,document_id,revision_id,ordinal,text,heading,locator,content_hash
          FROM source_blocks WHERE document_id=$1 AND revision_id=$2 AND id=$3`,[job.document_id,job.revision_id,args.source_block_id])).rows;
        if (Buffer.byteLength(JSON.stringify(blocks)) > 60000) return {blocks:[],truncated:true};
        return {blocks};
      }
      case 'edit.context': return readEditContext(job, args.path);
      case 'edit.page': return readEditContext(job, args.path, args.offset);
      case 'edit.propose': case 'edit.replace': return this.edits.stage(tool, args);
      case 'scratch.read': return {text:this.scratch.get(args.path) ?? ''};
      case 'scratch.write': {
        const next = new Map(this.scratch).set(args.path,args.text);
        if (Buffer.byteLength(JSON.stringify([...next])) > 65536) throw taskError('scratch_full');
        return {saved:true};
      }
      default: throw taskError('unknown_tool');
    }
  }
}

function validArguments(tool:PinnedTool,args:unknown):args is Record<string,string> {
  if (!args || typeof args !== 'object' || Array.isArray(args) || Buffer.byteLength(JSON.stringify(args)) > 32768) return false;
  const fields = tool.parameters.properties as Record<string,{maxLength:number}>;
  if (Object.keys(args).length !== Object.keys(fields).length) return false;
  for (const [key,value] of Object.entries(args)) {
    if (!Object.hasOwn(fields,key) || typeof value !== 'string' || !value.trim() || value.length>fields[key].maxLength) return false;
    if (key === 'source_block_id' && !z.uuid().safeParse(value).success) return false;
    if (key === 'path' && (value.startsWith('/') || value.includes('..') || value.includes('\\'))) return false;
  }
  return true;
}

// All tool invocations, including explicit user activations, pass this boundary.
// A provider cannot choose its own evidence grade or write to the ledger.
export class ToolGateway {
  private core:CoreProvider;
  private skills:SkillProvider;
  private remote:RemoteProvider;
  readonly sources:SourceBlock[] = [];
  constructor(private user:User,private input:TaskInput,private ledger:TaskLedger,
    private signal:AbortSignal,private assertActive:()=>Promise<void>) {
    this.remote = new RemoteProvider(user,assertActive);
    this.skills = new SkillProvider(user,ledger.job.id,input.plugins);
    this.core = new CoreProvider(user,ledger.job);
  }

  // Explicit, server-registered operations can use typed, revision-bound
  // arguments without exposing their providers to model-generated calls.
  static async callRegistered<T>(ledger: Pick<TaskLedger, 'run'>, context: Pick<WorkerContext, 'assertActive' | 'signal'>,
    call: { tool: string; input: Record<string, unknown>; pins: object; evidence: 'source' | 'none' },
    invoke: (signal: AbortSignal) => Promise<T>): Promise<T> {
    await context.assertActive();
    return ledger.run({ ...call, kind: 'tool', idempotent: true }, () => ({ tool_calls: 1 }), async () => {
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(30000)]);
      const output = await invoke(signal);
      await context.assertActive();
      if (signal.aborted) throw taskError('call_timeout');
      return { output };
    });
  }

  // Discovery is metered separately and sees no task data. Compare first, then
  // send only archived tool descriptions to the model.
  async checkCatalog() {
    for (const pin of this.input.plugins) {
      const checked = new Set<string>();
      for (const tool of pin.tools) {
        if (checked.has(tool.server)) continue;
        checked.add(tool.server);
        await this.remote.active(pin,tool);
        await this.ledger.run({kind:'tool',tool:'mcp.catalog',input:{server:tool.server},evidence:'none',idempotent:true,
          pins:{installation_id:pin.installation_id,catalog_digest:pin.catalog_digest}},
          left=>({egress_bytes:Math.max(1,Math.min(131072,left.egress_bytes))}),async reserved=>{
            const bytes = await this.remote.verify(pin,tool,this.signal,reserved.egress_bytes!);
            return {output:{verified:true},usage:{egress_bytes:bytes}};
          });
      }
    }
  }

  async call(call:ToolCall,explicit=false):Promise<string> {
    const tool = this.input.tools.find(t => t.name === call.name);
    const args = call.arguments;
    const remote = resolveRemote(this.input.plugins,call.name);
    const valid = tool && (remote ? Buffer.byteLength(JSON.stringify(args))<=32768 && schemaMatches(tool.parameters,args)
      : validArguments(tool,args));
    let refusal = !tool ? 'unknown_tool' : !valid ? 'arguments_invalid' : undefined;
    try { await this.assertActive(); }
    catch (e) { refusal = e instanceof HttpError && e.code === 'authorization_required' ? e.code : 'access_changed'; }
    const skill = tool?.provider==='core' && tool.tool.startsWith('skill.');
    const pin = skill && args && typeof args==='object' && 'name' in args ? this.skills.resolve(args.name) : undefined;
    if (skill && !refusal) {
      if (!pin) refusal = 'arguments_invalid';
      else try { await checkPin(this.user,pin); }
      catch (e) { refusal = e instanceof HttpError ? e.code : 'plugin_not_enabled'; }
    }
    if (remote && !refusal) {
      try { await this.remote.active(remote.pin,remote.tool); }
      catch (e) { refusal = e instanceof HttpError ? e.code : 'plugin_not_enabled'; }
    }
    const source = tool?.provider === 'core' && ['library.search','library.read'].includes(tool.tool);
    const evidence = source && !refusal ? 'source' : skill || remote ? 'external' : 'none';
    try {
      const binding = remote?.pin ?? pin;
      const pins = binding ? {provider:tool?.provider,installation_id:binding.installation_id,digest:binding.digest,
        grant_revision:binding.grant_revision,prepared_digest:binding.prepared_digest,catalog_digest:binding.catalog_digest,
        origin:remote?.tool.origin } : {source_fingerprint:this.input.source_fingerprint,
          ...(tool?.provider === 'core' && tool.tool.startsWith('edit.') && {edit_revision:this.ledger.job.revision_id})};
      const data = await this.ledger.run<ToolResult>({
        kind:skill && tool?.tool==='skill.load'?'skill':'tool', tool:tool?.tool ?? call.name, input:args, pins,
        evidence,idempotent:tool?.idempotent ?? false,refusal,
        serverLimit:remote && tool ? {id:tool.provider,calls:remote.tool.limits.max_calls_per_task} : undefined,
      }, left => ({tool_calls:1,...(remote ? {egress_bytes:Math.max(Buffer.byteLength(JSON.stringify(args))+1,Math.min(262144,left.egress_bytes))}:{})}),
      async reserved => {
        await this.assertActive();
        if (remote) {
          const {egress_bytes,...output} = await this.remote.call(remote.pin,remote.tool,args as Record<string,unknown>,this.signal,reserved.egress_bytes!);
          return {output,usage:{egress_bytes,truncated:output.truncated}};
        }
        if (!tool || !validArguments(tool,args)) throw taskError('arguments_invalid');
        const signal = AbortSignal.any([this.signal,AbortSignal.timeout(30000)]);
        const output = skill ? await this.skills.call(tool.tool,args,explicit) : await this.core.call(tool,args,signal);
        if (pin) await checkPin(this.user,pin);
        if (signal.aborted) throw taskError('call_timeout');
        await this.assertActive();
        return {output,usage:{truncated:output.truncated ?? false}};
      });
      if (skill && tool?.tool==='skill.load' && validArguments(tool,args)) this.skills.loaded.add(args.name);
      if (source) this.sources.push(...(data.blocks ?? []));
      if (tool?.provider === 'core' && tool.tool.startsWith('edit.') && validArguments(tool,args)) {
        this.core.edits.record(tool.tool,args);
      }
      // Rebuild scratch on replay without invoking any provider.
      if (!remote && tool?.tool === 'scratch.write' && data.saved && validArguments(tool,args)) this.core.scratch.set(args.path,args.text);
      return canonicalJson({evidence,data});
    } catch (error) {
      if (error instanceof HttpError && ['unknown_tool','arguments_invalid','scratch_full'].includes(error.code)) {
        return JSON.stringify({evidence:'none',error:error.code});
      }
      throw error;
    }
  }
}
