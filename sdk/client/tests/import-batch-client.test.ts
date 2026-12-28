import test from 'node:test';
import assert from 'node:assert/strict';
import { ImportBatchStore, type ImportBatch } from '../src/uploads/batches.js';
import { UploadStore } from '../src/uploads/store.js';
import type { UploadCapabilities } from '../src/uploads/types.js';
const caps:UploadCapabilities={max_file_bytes:10000,chunk_bytes:10,max_parallel_chunks:2,max_active_uploads:2,expires_after_hours:24,legacy_max_file_bytes:10000};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
test('batch scheduler hashes at most two files and keeps manifests separate from upload completion',async()=>{
  let hashes=0;let created=0;const controllers:AbortSignal[]=[];
  const uploadRequest=async<T>(path:string):Promise<T>=>{
    if(path==='/uploads/capabilities')return caps as T;
    if(path==='/uploads')return {items:[]} as T;
    throw new Error(`Unexpected upload ${path}`);
  };
  const uploads=new UploadStore(uploadRequest,async(_file,_bytes,_progress,signal)=>{hashes++;controllers.push(signal);return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));},async()=>{},()=>`upload-${++created}`);
  const files=Array.from({length:1000},(_,i)=>new File(['text'],`book-${i}.md`));
  const batch:ImportBatch={id:'batch',created_at:'2026-01-01T00:00:00Z',updated_at:'2026-01-01T00:00:00Z',project_id:null,status:'active',total:1000,offset:0,limit:100,items:files.map((file,ordinal)=>({id:`item-${ordinal}`,ordinal,filename:file.name,byte_size:file.size,sha256:null,attempt:1,upload_id:null,document_id:null,revision_id:null,job_id:null,saved:false,stage:'waiting',error:null}))};
  const request=async<T>(path:string):Promise<T>=>{
    if(path==='/import-batches')return {...batch,items:batch.items.slice(0,100)} as T;
    if(path.startsWith('/import-batches/batch?')){const url=new URL(path,'https://local.test');const offset=Number(url.searchParams.get('offset')??0);return {...batch,items:batch.items.slice(offset,offset+100)} as T;}
    throw new Error(`Unexpected manifest ${path}`);
  };
  const batches=new ImportBatchStore(request,uploads,()=> 'manifest');
  await batches.start(files);await tick();
  assert.equal(hashes,2);assert.equal(batches.snapshot().batches[0]!.items.filter(i=>i.stage==='waiting').length,998);
  batches.pause('batch');await tick();assert.ok(controllers.every(c=>c.aborted));
  assert.equal(hashes,2,'Paused batch does not start later files');
  batches.clear();uploads.clear();assert.equal(batches.snapshot().availableFiles.length,0);
});

test('restored batch reselection claims its slot before the asynchronous session refresh',async()=>{
  const session={id:'session',filename:'original.md',byte_size:4,sha256:'a'.repeat(64),chunk_bytes:10,total_chunks:1,received_chunks:[],received_bytes:0,status:'uploading' as const,import_item_id:'item',project_id:null,document_id:null,expires_at:new Date(Date.now()+100000).toISOString(),created_at:new Date().toISOString(),error:null,result:null};
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const refreshSignals:AbortSignal[]=[];
  const uploadRequest=async<T>(path:string,options?:RequestInit):Promise<T>=>{
    if(path==='/uploads/capabilities')return caps as T;
    if(path==='/uploads')return {items:[session,{...session,id:'old-failed-attempt',status:'failed',error:{code:'OLD',message:'Previous attempt failed'}}]} as T;
    if(path==='/uploads/session'){refreshSignals.push(options!.signal!);await gate;return session as T;}
    throw new Error(`Unexpected upload ${path}`);
  };
  const uploads=new UploadStore(uploadRequest,async()=>({sha256:'b'.repeat(64),chunks:['b'.repeat(64)]}),async()=>{});
  const batch:ImportBatch={id:'batch',created_at:'2026-01-01T00:00:00Z',updated_at:'2026-01-01T00:00:00Z',project_id:null,status:'active',total:1,offset:0,limit:100,items:[{id:'item',ordinal:0,filename:session.filename,byte_size:4,sha256:session.sha256,attempt:1,upload_id:session.id,document_id:null,revision_id:null,job_id:null,saved:false,stage:'uploading',error:null}]};
  const request=async<T>(path:string):Promise<T>=>path==='/import-batches?limit=20'?{items:[{id:'batch'}]} as T:structuredClone(batch) as T;
  const batches=new ImportBatchStore(request,uploads);
  try{
    await batches.initialize();
    assert.equal(batches.snapshot().batches[0]!.items[0]!.stage,'needs_file','An older failed upload cannot replace the manifest’s current attempt');
    await batches.selectFile('batch','item',new File(['fake'],'original.md'));
    await tick();
    assert.equal(refreshSignals.length,1);
    assert.equal(refreshSignals[0]!.aborted,false,'The scheduler must not abort and relaunch the same paused upload');
    assert.equal(uploads.snapshot().entries[0]!.stage,'checking');
    release();await tick();await tick();
    assert.equal(batches.snapshot().batches[0]!.items[0]!.stage,'needs_file');
    assert.match(batches.snapshot().batches[0]!.items[0]!.error!,/文件内容/);
    assert.deepEqual(batches.snapshot().availableFiles,[],'A rejected file must be selectable again');
  }finally{release();batches.clear();uploads.clear();}
});

test('changing accounts during initialization never posts the previous file manifest', async () => {
  const held = Promise.withResolvers<void>();
  let delay = true;
  const uploads = new UploadStore(async <T>(path: string): Promise<T> => {
    if (delay) await held.promise;
    return (path === '/uploads/capabilities' ? caps : { items: [] }) as T;
  });
  const calls: string[] = [];
  const store = new ImportBatchStore(async <T>(path: string): Promise<T> => {
    calls.push(path);
    return { items: [] } as T;
  }, uploads);
  try {
    const old = store.start([new File(['private'], 'private.csv')]);
    uploads.clear();
    store.clear();
    delay = false;
    await uploads.initialize();
    held.resolve();
    await assert.rejects(old, { name: 'AbortError' });
    assert.deepEqual(calls, []);
    assert.deepEqual(store.snapshot().availableFiles, []);
  } finally {
    held.resolve();
    store.clear();
    uploads.clear();
  }
});
