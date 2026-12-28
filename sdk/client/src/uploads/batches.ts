import { jsonRequest, errorMessage } from '../api.js';
import { withUploadRetry } from './transport.js';
import type { UploadStore } from './store.js';

import type { operations } from '../generated-api.js';

export type ImportBatch = operations['get_import_batches__id']['responses'][200]['content']['application/json'];
export type ImportItem = ImportBatch['items'][number];
interface Snapshot { batches:ImportBatch[]; paused:string[]; loading:boolean; error:string|null; availableFiles:string[]; hasMore:boolean }
type Requester=<T>(path:string,options?:RequestInit)=>Promise<T>;
/** Persist manifests on the server; browser File objects exist only for this account lifetime. */
export class ImportBatchStore {
  private state:Snapshot={batches:[],paused:[],loading:false,error:null,availableFiles:[],hasMore:false};
  private files=new Map<string,File>(); private linked=new Map<string,string>(); private started=new Set<string>();
  private listeners=new Set<()=>void>(); private epoch=0; private pending:Promise<void>|null=null; private initialized=false; private scheduling=false;
  private reschedule=false; private controller=new AbortController();
  private pages=1;
  private request:Requester; private uploads:UploadStore; private key:()=>string;
  constructor(request:Requester,uploads:UploadStore,key:()=>string=()=>crypto.randomUUID()){
    this.request=request;this.uploads=uploads;this.key=key;
    uploads.subscribe(()=>{ this.reconcile(); void this.schedule(); });
  }
  snapshot=()=>this.state;
  subscribe=(listener:()=>void)=>{this.listeners.add(listener);return()=>{this.listeners.delete(listener);};};
  private publish(patch:Partial<Snapshot>={}){this.state={...this.state,...patch,availableFiles:[...this.files.keys()]};for(const fn of this.listeners)fn();}
  clear(){this.epoch++;this.controller.abort();this.controller=new AbortController();this.files.clear();this.linked.clear();this.started.clear();this.pending=null;this.initialized=false;this.pages=1;this.state={batches:[],paused:[],loading:false,error:null,availableFiles:[],hasMore:false};this.publish();}
  private reconcile(){
    const entries=this.uploads.snapshot().entries;
    const byKey=new Map(entries.map(entry=>[entry.key,entry]));
    const bySession=new Map(entries.flatMap(entry=>entry.session?[[entry.session.id,entry] as const]:[]));
    const pending=new Map(entries.flatMap(entry=>!entry.session&&entry.target.import_item_id?[[entry.target.import_item_id,entry] as const]:[]));
    let changed=false;
    for(const batch of this.state.batches)for(const item of batch.items){
      if(batch.status==='cancelled')continue;
      // A crashed retry can leave older failed sessions in the upload history.
      // The manifest's current upload identity takes precedence over list order.
      const local=byKey.get(this.linked.get(item.id)??'');
      const entry=item.upload_id?bySession.get(item.upload_id):pending.get(item.id)??(local&&!['failed','cancelled','expired','completed'].includes(local.session?.status??'')?local:undefined);
      if(!entry)continue;
      this.linked.set(item.id,entry.key);this.started.add(item.id);
      if(entry.session&&item.upload_id!==entry.session.id){item.upload_id=entry.session.id;item.sha256=entry.session.sha256;changed=true;}
      if(entry.stage==='needs_file'&&!entry.hasFile&&this.files.delete(item.id))changed=true;
      // Server-derived parsing/search readiness is never overwritten by an old upload receipt.
      if(!item.saved){const stage=entry.stage==='completed'?'parsing':entry.stage;
        if(item.stage!==stage||item.error!==entry.error){item.stage=stage;item.error=entry.error;changed=true;}
        if(entry.session?.result){item.saved=true;item.document_id=entry.session.result.id;item.revision_id=entry.session.result.revision_id;item.job_id=entry.session.result.job_id;this.files.delete(item.id);changed=true;}}
    }
    if(changed)this.publish({batches:[...this.state.batches]});
  }
  async initialize(){if(this.initialized)return;const epoch=this.epoch;await this.refresh();if(this.epoch===epoch)this.initialized=true;}
  async refresh():Promise<void>{
    if(this.pending)return this.pending;
    const epoch=this.epoch;const {signal}=this.controller;this.publish({loading:true,error:null});
    const run=(async()=>{
      await this.uploads.initialize();
      signal.throwIfAborted();
      const batches:ImportBatch[]=[];
      let hasMore=false;
      for(let page=0;page<this.pages;page++){
        const list=await this.request<{items:{id:string}[]}>(`/import-batches?limit=20${page?`&offset=${page*20}`:''}`,{signal});
        for(const row of list.items){const batch=await this.load(row.id,signal);if(this.epoch!==epoch)return;batches.push(batch);}
        hasMore=list.items.length===20;if(!hasMore)break;
      }
      if(this.epoch!==epoch)return;
      this.publish({batches,hasMore});this.reconcile();void this.schedule();
    })().catch(error=>{if(this.epoch===epoch)this.publish({error:errorMessage(error)});}).finally(()=>{if(this.epoch===epoch){this.pending=null;this.publish({loading:false});}});
    this.pending=run;return run;
  }
  async loadMore(){if(this.pending)return;this.pages++;await this.refresh();}
  private async load(id:string,signal:AbortSignal):Promise<ImportBatch>{
    signal.throwIfAborted();
    const batch=await this.request<ImportBatch>(`/import-batches/${id}?limit=100`,{signal});
    for(let offset=100;offset<batch.total;offset+=100){const page=await this.request<ImportBatch>(`/import-batches/${id}?offset=${offset}&limit=100`,{signal});batch.items.push(...page.items);}
    return batch;
  }
  async start(files:File[],projectId?:string):Promise<string>{
    if(!files.length||files.length>1000)throw new Error('每批请选择 1–1000 个文件');
    // Capture before initialize: a later account can have a ready queue of its own.
    const epoch=this.epoch;const {signal}=this.controller;await this.uploads.initialize();
    signal.throwIfAborted();
    const max=this.uploads.snapshot().capabilities?.max_file_bytes;
    if(!max)throw new Error('无法取得上传配置');
    for(const file of files)if(!file.size||file.size>max)throw new Error(`文件大小无效：${file.name}`);
    const options={...jsonRequest('POST',{items:files.map(file=>({filename:file.name,byte_size:file.size})),...(projectId?{project_id:projectId}:{})}),headers:{'Idempotency-Key':this.key()},signal};
    const created=await withUploadRetry(()=>this.request<ImportBatch>('/import-batches',options),signal);
    const batch=created.total>created.items.length?await this.load(created.id,signal):created;
    if(this.epoch!==epoch)throw new Error('账号已变化，请重新打开导入任务');
    for(const item of batch.items)this.files.set(item.id,files[item.ordinal]!);
    this.pages=Math.max(this.pages,Math.ceil((this.state.batches.length+1)/20));
    this.publish({batches:[batch,...this.state.batches.filter(b=>b.id!==batch.id)]});void this.schedule();return batch.id;
  }
  private async schedule(){
    if(this.scheduling){this.reschedule=true;return;}this.scheduling=true;const epoch=this.epoch;
    try{
      const cap=this.uploads.snapshot().capabilities; if(!cap)return;
      for(const batch of this.state.batches){
        if(batch.status!=='active'||this.state.paused.includes(batch.id))continue;
        for(const item of batch.items){
          if(item.saved)continue;
          const key=this.linked.get(item.id);
          const prior=key?this.uploads.snapshot().entries.find(e=>e.key===key):undefined;
          const file=this.files.get(item.id);
          if(!file)continue;
          if(prior?.stage!=='paused'&&(this.started.has(item.id)||!['waiting','needs_file'].includes(item.stage)))continue;
          // A paused server session already owns its slot. Resume it before considering new files.
          if(prior?.stage==='paused'&&prior.session?.status==='uploading'&&file){await this.uploads.resume(prior.key,file);continue;}
          const active=this.uploads.snapshot().entries.filter(e=>e.session?['uploading','assembling'].includes(e.session.status):['checking','uploading'].includes(e.stage)).length;
          if(active>=Math.min(2,cap.max_active_uploads))return;
          if(prior?.stage==='paused'&&file){await this.uploads.resume(prior.key,file);continue;}
          this.started.add(item.id);
          try{const key=await this.uploads.start(file,{import_item_id:item.id,...(batch.project_id?{project_id:batch.project_id}:{})});if(epoch!==this.epoch)return;this.linked.set(item.id,key);}
          catch(error){if(epoch!==this.epoch)return;item.stage='error';item.error=errorMessage(error);this.publish({batches:[...this.state.batches]});}
        }
      }
    }finally{this.scheduling=false;if(this.reschedule){this.reschedule=false;void this.schedule();}}
  }
  pause(id:string){if(!this.state.paused.includes(id))this.publish({paused:[...this.state.paused,id]});const batch=this.state.batches.find(b=>b.id===id);for(const item of batch?.items??[]){const key=this.linked.get(item.id);if(key)this.uploads.pause(key);}}
  async resume(id:string){this.publish({paused:this.state.paused.filter(value=>value!==id)});await this.schedule();}
  async selectFile(batchId:string,itemId:string,file:File){
    const batch=this.state.batches.find(b=>b.id===batchId);const item=batch?.items.find(i=>i.id===itemId);if(!item||!batch||item.saved)return;
    if(file.size!==item.byte_size)throw new Error('文件大小不符，请选择原文件');
    this.files.set(item.id,file);const key=this.linked.get(item.id);
    if(key)await this.uploads.provideFile(key,file);else {this.started.delete(item.id);item.stage='needs_file';}
    this.publish({batches:[...this.state.batches]});if(!this.state.paused.includes(batch.id))void this.schedule();
  }
  async cancel(id:string){
    const batch=this.state.batches.find(b=>b.id===id);this.pause(id);
    await this.request(`/import-batches/${id}/cancel`,jsonRequest('POST',{}));
    for(const item of batch?.items??[]){this.files.delete(item.id);const key=this.linked.get(item.id);if(key&&!item.saved)await this.uploads.cancel(key);}
    await this.refresh();
  }
  async retry(batchId:string,itemId:string){
    const previous=this.state.batches.find(b=>b.id===batchId)?.items.find(i=>i.id===itemId);
    const linked=this.linked.get(itemId);
    const transfer=this.uploads.snapshot().entries.find(entry=>entry.key===linked);
    // Network/hash errors can reuse the same idempotent upload and its received chunks.
    if(previous&&!previous.saved&&transfer?.stage==='error'&&(!transfer.session||transfer.session.status==='uploading')){
      await this.uploads.resume(transfer.key);return;
    }
    const epoch=this.epoch;const {signal}=this.controller;await this.request(`/import-batches/${batchId}/items/${itemId}/retry`,{...jsonRequest('POST',{}),signal});
    if(epoch!==this.epoch)return;
    const batch=await this.load(batchId,signal);if(epoch!==this.epoch)return;
    const item=batch.items.find(i=>i.id===itemId);const oldKey=this.linked.get(itemId);
    if(oldKey){await this.uploads.cancel(oldKey);this.uploads.dismiss(oldKey);}
    this.started.delete(itemId);this.linked.delete(itemId);
    this.publish({batches:this.state.batches.map(b=>b.id===batchId?batch:b)});
    if(item&&!item.saved)void this.schedule();
  }
}
