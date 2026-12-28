import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { rm } from 'node:fs/promises';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
test('persistent import manifests, allocation, retry fences and saved-original preservation',{skip:process.env.FERAE_INTEGRATION_TESTS!=='1'},async t=>{
  requireDisposableDatabase();
  const [{db,migrate,closeDb},imports,uploads]=await Promise.all([import('../../server/db.js'),import('../../server/imports/store.js'),import('../../server/uploads/store.js')]);
  await migrate();
  const workspace=randomUUID();const owner={id:randomUUID(),workspace_id:workspace,name:'Importer',role:'member' as const};const admin={...owner,id:randomUUID(),name:'Admin',role:'admin' as const};
  const paths:string[]=[];
  try{
    await db.query('INSERT INTO workspaces(id,name) VALUES($1,$2)',[workspace,'Import integration']);
    for(const user of [owner,admin])await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$4)',[user.id,workspace,user.name,user.role]);
    const data=Buffer.from('# Durable batch\nOriginal content.');
    const key=randomUUID();const input={items:Array.from({length:1000},(_,index)=>({filename:`book-${index}.md`,byte_size:data.length}))};
    const batch=await imports.createBatch(owner,input,key);
    await t.test('1000-file manifest is paginated, private and reserves no upload slots',async()=>{
      assert.equal(batch.total,1000);assert.equal(batch.items.length,100);
      assert.equal((await imports.readBatch(owner,batch.id,900,100)).items.length,100);
      assert.equal((await imports.createBatch(owner,input,key)).id,batch.id);
      await assert.rejects(imports.createBatch(owner,{items:input.items.slice(1)},key),{code:'IDEMPOTENCY_CONFLICT'});
      await assert.rejects(imports.readBatch(admin,batch.id),{code:'IMPORT_NOT_FOUND'});
      assert.equal(Number((await db.query('SELECT count(*) FROM upload_sessions WHERE user_id=$1',[owner.id])).rows[0].count),0);
      await assert.rejects(imports.createBatch(owner,{items:[...input.items,input.items[0]]},randomUUID()),{code:'IMPORT_ITEMS'});
    });
    const first=batch.items[0]!;const second=batch.items[1]!;const third=batch.items[2]!;
    const body=(item:typeof first)=>({filename:item.filename,byte_size:data.length,sha256:hash(data),import_item_id:item.id});
    const a=await uploads.createUpload(owner,body(first));const b=await uploads.createUpload(owner,body(second));
    await t.test('item identity deduplicates racing starts and allocation stays bounded',async()=>{
      assert.equal((await uploads.createUpload(owner,body(first),randomUUID())).id,a.id);
      await assert.rejects(uploads.createUpload(owner,body(third)),{code:'UPLOAD_LIMIT'});
      await assert.rejects(uploads.createUpload(admin,body(first)),{code:'IMPORT_NOT_FOUND'});
    });
    await uploads.receiveChunk(owner,String(a.id),0,hash(data),Readable.from([data]));
    await uploads.completeUpload(owner,String(a.id));await uploads.processNextUpload();
    const saved=await uploads.uploadDto(owner,String(a.id));assert.equal(saved.status,'completed',JSON.stringify(saved));
    const original=(saved.result as {id:string;revision_id:string;job_id:string});
    paths.push((await db.query('SELECT storage_path FROM document_revisions WHERE id=$1',[original.revision_id])).rows[0].storage_path);
    await t.test('saved item retries parsing and never uploads a second original',async()=>{
      const status=(await imports.readBatch(owner,batch.id)).items[0]!;assert.equal(status.saved,true);assert.equal(status.stage,'parsing');
      await db.query("UPDATE research_jobs SET status='failed' WHERE id=$1",[original.job_id]);
      await db.query("UPDATE document_revisions SET parse_status='failed' WHERE id=$1",[original.revision_id]);
      await Promise.all(Array.from({length:20},()=>imports.retryItem(owner,batch.id,first.id)));
      const retried=(await imports.readBatch(owner,batch.id)).items[0]!;assert.notEqual(retried.job_id,original.job_id);assert.equal(retried.document_id,original.id);
      assert.equal(retried.attempt,2,'Concurrent retry requests must produce a single new attempt');
      assert.equal((await uploads.createUpload(owner,body(first))).id,a.id);
      assert.equal(Number((await db.query('SELECT count(*) FROM documents WHERE owner_id=$1',[owner.id])).rows[0].count),1);
    });
    await t.test('failed upload retry preserves original digest and rejects wrong file',async()=>{
      await uploads.cancelUpload(owner,String(b.id));await imports.retryItem(owner,batch.id,second.id);
      await assert.rejects(uploads.createUpload(owner,{...body(second),sha256:hash(Buffer.from('wrong'))}),{code:'IMPORT_FILE_MISMATCH'});
      const retried=await uploads.createUpload(owner,body(second));assert.notEqual(retried.id,b.id);
    });
    await t.test('batch cancellation fences later allocations and retains saved originals',async()=>{
      await imports.cancelBatch(owner,batch.id);
      await assert.rejects(uploads.createUpload(owner,body(third)),{code:'IMPORT_CANCELLED'});
      await assert.rejects(imports.retryItem(owner,batch.id,third.id),{code:'IMPORT_CANCELLED'});
      assert.equal((await db.query('SELECT 1 FROM document_revisions WHERE id=$1',[original.revision_id])).rowCount,1);
      const cancelled=await imports.readBatch(owner,batch.id);
      assert.equal(cancelled.items[1]!.stage,'cancelled');
      assert.equal(cancelled.items[0]!.stage,'saved','Queued parsing is terminally cancelled while the original remains saved');
      assert.equal((await db.query('SELECT status FROM research_jobs WHERE id=$1',[cancelled.items[0]!.job_id])).rows[0].status,'cancelled');
    });
    await uploads.cleanupUploads();
  }finally{
    await db.query('DELETE FROM documents WHERE workspace_id=$1',[workspace]);
    await db.query('DELETE FROM users WHERE workspace_id=$1',[workspace]);
    await db.query('DELETE FROM workspaces WHERE id=$1',[workspace]);
    await Promise.all(paths.map(path=>rm(path,{force:true})));await closeDb();
  }
});
