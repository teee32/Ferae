import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {memoryLab} from './memory-fixture.mjs';

test('publication and visibility are checked after the final lock wait', {
  skip:process.env.FERAE_INTEGRATION_TESTS!=='1',timeout:120_000,
}, async t=>{
  const tmp = await mkdtemp(join(tmpdir(),'ferae-fences-'));
  t.after(()=>rm(tmp,{recursive:true,force:true}));
  process.env.DATA_DIR=tmp;
  const {a,b,bob,api,member,db,enable,item,project,provider,model} = await memoryLab(t);
  const project_id = await project();
  await enable(b,{include_shared:true});
  await a('POST','projects/'+project_id+'/members',{user_id:bob.id,role:'viewer'});

  async function publish(label) {
    const entry = await item(a,label,{project_id,category:'method'});
    const {id,version} = await a('POST','memory/items/'+entry.id+'/share',{expected_version:entry.version,action:'share'});
    return {id,version};
  }

  // Hold an unchanged row so the waiter cannot rely on PostgreSQL rechecking
  // a WHERE predicate as it would after a concurrent version-changing update.
  async function block(table,id,start,until) {
    const gate = await db.connect();
    try {
      await gate.query('BEGIN');
      const {rows:[{pid}]} = await gate.query('SELECT pg_backend_pid() AS pid FROM '+table+' WHERE id=$1 FOR UPDATE',[id]);
      start();
      let blocked = false;
      for(let i=0;i<100;i++){
        const {rows:[{waiting}]} = await db.query('SELECT EXISTS(SELECT FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS waiting',[pid]);
        if (await until()) {
          assert.ok(blocked,'must observe a waiter before expiry');
          return;
        }
        blocked ||= waiting;
        await delay(50);
      }
      assert.fail('deadline did not elapse');
    } finally { await gate.query('ROLLBACK'); gate.release(); }
  }

  await t.test('version reads wait on an Agent before pinning its items for erasure', async()=>{
    const persona = await a('POST','memory/agents',{name:'Technical editor'},201);
    const note = await item(a,'Use compact footnotes',{agent_id:persona.id});
    const path = 'memory/items/'+note.id+'/versions';
    const gate = await db.connect();
    let request;
    try {
      await gate.query('BEGIN');
      // Match the first row lock of DELETE /memory/agents/:id. A detail
      // refresh must not block the second lock while waiting on this one.
      await gate.query('SELECT id FROM memory_agents WHERE id=$1 FOR UPDATE',[persona.id]);
      request = a('GET',path);
      const deadline = Date.now()+5000;
      while (!(await gate.query('SELECT FROM pg_locks WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))')).rowCount) {
        assert.ok(Date.now()<deadline,'GET must wait on the Agent');
        await delay(20);
      }
      await gate.query('SELECT id FROM memory_items WHERE id=$1 FOR UPDATE NOWAIT',[note.id]);
    } finally {
      await gate.query('ROLLBACK');
      gate.release();
      if (request) assert.equal((await request).items.length,1);
    }
    await a('DELETE','memory/agents/'+persona.id,{expected_version:persona.version});
    await a('GET',path,undefined,404);
  });

  for (const type of ['recall','search']) {
    await t.test(type+' omits a shared projection that expired while locking the next one',async()=>{
      const second = await publish(type+' lock gate');
      const early = await publish(type+' expiring projection');
      const body = type==='recall' ? {q:type,project_id,items:[early,second]} : {project_id,q:type,shared:true};
      // Load the tokenizer and the exact query before the measured
      // interval. Cold start must not consume the simulated lifetime.
      const warm = await b('POST','memory/'+type,body);
      assert.deepEqual(warm.items.map(hit=>(hit.item??hit).id),[early.id,second.id]);
      await db.query("UPDATE memory_items SET expires_at=clock_timestamp()+interval '2400 milliseconds' WHERE id=$1",[early.id]);
      let request;
      await block('memory_items',second.id,()=>{request=b('POST','memory/'+type,body,type==='recall'?[200,409]:200);},
        async()=>(await db.query('SELECT expires_at<=clock_timestamp() AS expired FROM memory_items WHERE id=$1',[early.id])).rows[0].expired);
      const response = await request;
      assert.ok(!response.items?.some(hit=>(hit.item??hit).id===early.id));
      await b('GET','memory/items/'+early.id,undefined,404);
    });
  }

  await t.test('legacy archived-project questions can omit auto memory without loosening explicit selection',async()=>{
    const modelDef = await provider(a,'chat');
    const {startResearchWorker} = await import('../../server/research/worker.ts');
    const stop = await startResearchWorker();
    const second = await project();
    const note = await item(a,'Always use English',{project_id:second});
    let doc;
    try {
      const form = new FormData();
      form.set('project_id',second);
      form.set('file',new Blob(['Turbine cooling efficiency test.'],{type:'text/markdown'}),'article.md');
      const upload = await fetch(api+'documents',{method:'POST',headers:member,body:form});
      assert.equal(upload.status,201);
      doc = await upload.json();
      for(let i=0;i<160;i++) {
        const {status} = await a('GET','jobs/'+doc.job_id);
        if(status==='succeeded') break;
        if(i===159) assert.fail('document parsing timed out');
        await delay(100);
      }
    } finally { await stop(); }
    const current = await a('GET','projects/'+second);
    await a('PATCH','projects/'+second,{version:current.version,status:'archived'});
    const input = {question:'Turbine',project_id:second,provider_id:modelDef.provider_id,retrieval_mode:'fulltext',
      include_archived:true,document_ids:[doc.id]};
    const prior = await a('POST','conversations',input);
    assert.ok(prior.answer);
    await enable(a,{provider_revision_ids:[modelDef.id],auto_capture:true});
    const after = await a('POST','conversations',input);
    const off = await a('POST','conversations',{...input,memory:{mode:'off'}});
    assert.ok(after.answer && off.answer);
    assert.equal((await db.query('SELECT FROM memory_uses WHERE target_id=$1',[after.id])).rowCount,0);
    await a('POST','conversations',{...input,memory:{mode:'selected',items:[{id:note.id,version:1}]}},[404,409]);
    assert.equal(model.state.chatCalls,3);
  });

  await t.test('a heartbeat cannot revive an expired indexing lease',async()=>{
    const {claimMemoryJob,runMemoryJob} = await import('../../server/memory/worker.ts');
    const em = await provider();
    await enable(a,{provider_revision_ids:[em.id]},1);
    const record = await item(a,'Temporary turbine cooling scenario',{category:'method'});
    const task = await a('POST','memory/jobs',{kind:'index',items:[{id:record.id,version:record.version}],
      provider_revision_id:em.id,grant_id:em.grant_id},202,{'idempotency-key':randomUUID()});
    const claim = await claimMemoryJob();
    assert.equal(claim.id,task.id);
    const entered=Promise.withResolvers(), proceed=Promise.withResolvers();
    model.state.beforeEmbeddingResponse=async()=>{entered.resolve();await proceed.promise;};
    const running = runMemoryJob(claim);
    await entered.promise;
    try {
      await db.query("UPDATE memory_jobs SET lease_until=clock_timestamp()+interval '3100 milliseconds' WHERE id=$1",[task.id]);
      await block('memory_jobs',task.id,()=>{},
        async()=>(await db.query('SELECT lease_until<=clock_timestamp() AS expired FROM memory_jobs WHERE id=$1',[task.id])).rows[0].expired);
      await delay(100);
      assert.equal((await db.query('SELECT lease_until>clock_timestamp() AS renewed FROM memory_jobs WHERE id=$1',[task.id])).rows[0].renewed,false);
    } finally { proceed.resolve();await running; }
    assert.equal((await db.query('SELECT FROM memory_embeddings WHERE item_id=$1',[record.id])).rowCount,0);
    assert.equal(await claimMemoryJob(),undefined);
    assert.equal((await a('GET','memory/jobs/'+task.id)).error_code,'memory_delivery_unknown');
  });
});
