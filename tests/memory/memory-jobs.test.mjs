import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { memoryLab } from './memory-fixture.mjs';

test('maintenance leases, exact execution grants, incremental outcomes and reusable methods', {
  skip: process.env.FERAE_INTEGRATION_TESTS!=='1', timeout:180_000,
}, async t => {
  const tmp = await mkdtemp(join(tmpdir(),'ferae-memory-'));
  t.after(() => rm(tmp,{recursive:true,force:true}));
  process.env.DATA_DIR = tmp;
  const {a,b,db,api,member,provider,item,project,model,enable,alice,matches} = await memoryLab(t);
  const { claimMemoryJob,runMemoryJob } = await import('../../server/memory/worker.ts');
  const { startResearchWorker } = await import('../../server/research/worker.ts');
  const launch = (input={kind:'organize'},key=randomUUID(),code=202) =>
    a('POST','memory/jobs',input,code,{'idempotency-key':key});
  const get = job => a('GET','memory/jobs/'+job.id);
  const execute = async job => {
    const claim = await claimMemoryJob();
    assert.equal(claim?.id,job.id);
    await runMemoryJob(claim);
    return get(job);
  };
  const expireLease = job=>db.query("UPDATE memory_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[job.id]);
  const count = async table => Number((await db.query('SELECT count(*) FROM '+table)).rows[0].count);
  const em = await provider();
  const config = await enable(a,{provider_revision_ids:[em.id]});
  const value = await item(a,'Copper calibration reference under cooling',{category:'method'});
  const duplicate = await item(a,'Copper calibration reference under cooling.',{category:'method'});
  const old = await item(a,'Expired protocol',{category:'method'});
  await db.query("UPDATE memory_items SET expires_at=clock_timestamp()-interval '1 hour' WHERE id=$1",[old.id]);
  const index = {kind:'index',grant_id:em.grant_id,provider_revision_id:em.id,items:[{id:value.id,version:1}]};

  await t.test('replay, concurrent claims, cold restart and SSE resume publish exactly one linked batch',async()=>{
    const key = randomUUID();
    const [job,repeat] = await Promise.all([launch(undefined,key),launch(undefined,key)]);
    assert.equal(job.id,repeat.id);
    await launch(index,key,409);
    const path = 'memory/jobs/'+job.id;
    await b('GET',path,undefined,404);
    await b('POST',path+'/cancel',{},404);
    await b('GET',path+'/events',undefined,404);
    await a('GET',path+'/events?cursor=-1',undefined,400);
    const response = await fetch(api+path+'/events',{headers:member});
    assert.equal(response.status,200);
    const initial = (await Promise.all(Array.from({length:4},()=>claimMemoryJob()))).filter(Boolean);
    assert.equal(initial.length,1);
    assert.equal(initial[0].id,job.id);
    await expireLease(job);
    const resumed = await claimMemoryJob();
    assert.equal(resumed.attempts,2);
    assert.notEqual(resumed.lease_owner,initial[0].lease_owner);
    await runMemoryJob(initial[0]);
    assert.equal((await get(job)).status,'running');
    assert.equal(await count('memory_links'),0);
    await runMemoryJob(resumed);
    const done = await get(job);
    assert.equal(done.status,'succeeded',done.error_code);
    assert.equal(done.progress.retired,1);
    assert.equal(done.progress.linked,1);
    const frames = await response.text();
    assert.match(frames,/event: memory_job/);
    assert.match(frames,/event: complete/);
    assert.doesNotMatch(frames,/Copper|agent_id|grant_id|plan|lease_owner/);
    const replay = await fetch(api+path+'/events?cursor=0',{headers:{...member,'Last-Event-ID':done.event_cursor}});
    assert.match(await replay.text(),/event: complete/);
    const reflected = await a('GET','memory/items/'+value.id+'/reflect');
    assert.equal(reflected.linked[0].id,duplicate.id);
    assert.equal(reflected.linked[0].relation,'similar');
    await a('DELETE','memory/items/'+duplicate.id,{expected_version:1});
    assert.deepEqual((await a('GET','memory/items/'+value.id+'/reflect')).linked,[]);
    assert.equal((await execute(await launch())).progress.processed,0);
    assert.equal(model.state.embeddingCalls,0);
  });

  await t.test('shutdown during a maintenance claim preserves retries and the event cursor',async subtest=>{
    const job = await launch();
    subtest.after(async()=>{ await db.query('DELETE FROM memory_jobs WHERE id=$1',[job.id]); });
    const before = await get(job);
    const stop = new AbortController();
    const holder = await db.connect();
    let pending;
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE memory_jobs IN SHARE MODE');
      pending = claimMemoryJob(false,stop.signal);
      const deadline = Date.now()+5000;
      while (!(await holder.query('SELECT FROM pg_locks WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))')).rowCount) {
        assert.ok(Date.now()<deadline,'claim did not reach the database lock');
        await wait(10);
      }
      stop.abort();
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    await assert.rejects(pending,{name:'AbortError'});
    assert.deepEqual(await get(job),before);
    const resumed = await execute(job);
    assert.equal(resumed.status,'succeeded');
    assert.equal(resumed.attempts,1);
  });

  await t.test('changes coalesce by generation and a maintenance cursor never rewrites the body',async()=>{
    const note = await item(a,'Zinc sample series',{category:'method'});
    const path = 'memory/items/'+note.id;
    const pending = async()=> (await db.query('SELECT version FROM memory_changes WHERE item_id=$1',[note.id])).rows;
    const physical = async()=> (await db.query('SELECT xmin::text,ctid::text,version FROM memory_items WHERE id=$1',[note.id])).rows[0];
    assert.deepEqual(await pending(),[{version:1}]);
    await a('PATCH',path,{expected_version:1,content:'Revised zinc series'});
    await a('PATCH',path,{expected_version:2,importance:4});
    assert.deepEqual(await pending(),[{version:3}]);
    const before = await physical();
    assert.equal((await execute(await launch())).progress.processed,1);
    assert.deepEqual(await pending(),[]);
    assert.deepEqual(await physical(),before);
    assert.equal((await execute(await launch())).progress.processed,0);
    await a('PATCH',path,{expected_version:3,importance:5});
    assert.deepEqual(await pending(),[{version:4}]);
    await a('DELETE',path,{expected_version:4});
    assert.deepEqual(await pending(),[]);
  });

  await t.test('interactive writes defer only busy rows to the next batch',async()=>{
    const held = await item(a,'Trial analysis at 60 K',{category:'method'});
    await item(a,'A second new record',{category:'method'});
    const gate = await db.connect();
    try {
      await gate.query('BEGIN');
      await gate.query('SELECT id FROM memory_items WHERE id=$1 FOR UPDATE',[held.id]);
      const batch = await execute(await launch());
      assert.equal(batch.status,'succeeded');
      assert.equal(batch.progress.processed,1);
      assert.equal(batch.attempts,1);
      assert.equal((await db.query('SELECT version FROM memory_changes WHERE item_id=$1',[held.id])).rows[0].version,held.version);
    } finally { await gate.query('ROLLBACK'); gate.release(); }
    assert.equal((await execute(await launch())).progress.processed,1);
  });

  await t.test('a reader arriving while related notes are checked is not queued behind the batch',async()=>{
    const {id:agent_id} = await a('POST','memory/agents',{name:'Measurements'},201);
    const held = await item(a,'A copper report for this laboratory',{category:'method',agent_id});
    const other = await item(a,'A copper report for this laboratory',{category:'method'});
    const peer = await item(a,'A copper report for this laboratory.',{category:'method',agent_id});
    const gate = await db.connect();
    const foreground = await db.connect();
    let running;
    try {
      await gate.query('BEGIN');
      const { rows:[{pid}] } = await gate.query('SELECT pg_backend_pid() AS pid FROM memory_agents WHERE id=$1 FOR UPDATE',[agent_id]);
      const job = await launch();
      const claim = await claimMemoryJob();
      assert.equal(claim.id,job.id);
      running = runMemoryJob(claim);
      // Stop the scope check after the worker has read its batch. No sleeps
      // determine success. Confirm PostgreSQL is actually waiting on us.
      const deadline = Date.now()+3000;
      while (!(await db.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',[pid])).rowCount) {
        assert.ok(Date.now()<deadline,'worker reached the shared scope check');
        await wait(10);
      }
      await foreground.query('BEGIN');
      await foreground.query('SELECT id FROM memory_items WHERE id=$1 FOR SHARE NOWAIT',[held.id]);
      await gate.query('ROLLBACK');
      await running;
      assert.equal((await get(job)).progress.processed,3);
      assert.equal((await db.query('SELECT version FROM memory_changes WHERE item_id=$1',[held.id])).rowCount,0);
    } finally {
      await gate.query('ROLLBACK'); gate.release();
      await foreground.query('ROLLBACK'); foreground.release();
      await running;
    }
    assert.equal((await execute(await launch())).progress.processed,0);
    const {linked} = await a('GET','memory/items/'+held.id+'/reflect');
    assert.deepEqual(linked.map(row=>row.id),[peer.id]);
    assert.deepEqual((await a('GET','memory/items/'+other.id+'/reflect')).linked,[]);
  });

  await t.test('authorization failures cannot publish, cancellation fences late results, unknown egress never retries',async()=>{
    const unauthorized = {...index,grant_id:randomUUID()};
    await launch(unauthorized,randomUUID(),409);
    const aborted = await launch(index);
    const stop = await a('POST','memory/jobs/'+aborted.id+'/cancel',{});
    assert.equal(stop.status,'cancelled');
    assert.equal(await claimMemoryJob(),undefined);
    const pending = await launch(index);
    const held = await claimMemoryJob();
    assert.equal(held.id,pending.id);
    await db.query('UPDATE memory_jobs SET dispatched_at=clock_timestamp() WHERE id=$1',[pending.id]);
    await expireLease(pending);
    assert.equal(await claimMemoryJob(),undefined);
    assert.equal((await get(pending)).error_code,'memory_delivery_unknown');
    assert.equal(model.state.embeddingCalls,0);
    const changed = await launch(index);
    model.state.beforeEmbeddingResponse = async()=>{
      model.state.beforeEmbeddingResponse=undefined;
      await a('POST','memory/jobs/'+changed.id+'/cancel',{});
    };
    assert.equal((await execute(changed)).status,'cancelled');
    assert.equal(await count('memory_embeddings'),0);
    const accepted = await launch(index);
    assert.doesNotMatch(JSON.stringify(accepted),/grant_id|items|Copper|plan|lease/);
    const ok = await execute(accepted);
    assert.equal(ok.status,'succeeded',ok.error_code);
    assert.equal(ok.progress.indexed,1);
    assert.equal(await count('memory_embeddings'),1);
    const another = await launch(index);
    await a('PATCH','memory/items/'+value.id,{expected_version:1,content:'Updated copper cooling'});
    assert.equal((await get(another)).status,'cancelled');
    assert.equal(await count('memory_embeddings'),0);
    const current = {...index,items:[{id:value.id,version:2}]};
    const stopSettings = await launch(current);
    const enabled = await enable(a,{token_budget:700},config.version);
    assert.equal((await get(stopSettings)).status,'cancelled');
    const inactive = await launch(current);
    const lease = await claimMemoryJob();
    await db.query('UPDATE execution_grants SET revoked_at=clock_timestamp() WHERE id=$1',[em.grant_id]);
    await runMemoryJob(lease);
    assert.equal((await get(inactive)).status,'failed');
    assert.equal(model.state.embeddingCalls,2);
    assert.equal(await count('memory_embeddings'),0);
    const after = await enable(a,{background:true,learn_from_tasks:true,provider_revision_ids:[]},enabled.version);
    assert.equal(after.version,3);
  });

  await t.test('genuine CSV successes and failures yield distinct reviewed experiences and a parameterized workflow',async()=>{
    const project_id = await project();
    const form = new FormData();
    const secretColumn='confidentialHarnessLabel';
    form.set('project_id',project_id);
    form.set('file',new Blob(['x,'+secretColumn+'\n1,10\n2,20'],{type:'text/csv'}),'privateHarness.csv');
    const upload=await fetch(api+'documents',{method:'POST',headers:member,body:form});
    assert.equal(upload.status,201);
    const doc=await upload.json();
    const file={document_id:doc.id,revision_id:doc.revision_id};
    const prefix='projects/'+project_id+'/workflows/';
    const run = (payload)=>a('POST',prefix+'runs',payload,202,{'idempotency-key':randomUUID()});
    const raw={file,x:'x',y:secretColumn,style:'line',limit:20};
    const jobs=[await run(raw),await run(raw),await run({...raw,y:'absentHarnessColumn'})];
    const cancelled = await run(raw);
    await a('POST','jobs/'+cancelled.id+'/cancel',{});
    const until = async fn => {
      for (let i=0;i<400;i++) {
        const outcome=await fn();
        if (outcome) return outcome;
        await wait(125);
      }
      assert.fail('Timed out waiting for actual worker publication');
    };
    const waitJob = receipt => until(async()=>{
      const result=await a('GET','jobs/'+receipt.id);
      return ['succeeded','failed','cancelled'].includes(result.status) && result;
    });
    const stop = await startResearchWorker();
    try {
      const results=await Promise.all(jobs.map(waitJob));
      assert.deepEqual(results.map(j=>j.status),['succeeded','succeeded','failed']);
      assert.equal(results[2].error_code,'missing_column');
      const pending = await until(async()=> {
        const entries=await a('POST','memory/search',{project_id,status:'pending'});
        return entries.items.length===2 && entries.items.find(m=>m.occurrences===2) && entries.items;
      });
      const method = pending.find(m=>m.category==='method'), lesson=pending.find(m=>m.category==='lesson');
      assert.deepEqual(method.source.job_ids.sort(),jobs.slice(0,2).map(j=>j.id).sort());
      assert.equal(method.occurrences,2);
      assert.match(lesson.content,/找不到列/);
      assert.deepEqual(lesson.source.job_ids,[jobs[2].id]);
      assert.doesNotMatch(JSON.stringify(pending),/Harness|absent|script|api_key/);
      assert.equal((await db.query('SELECT FROM memory_task_sources WHERE user_id=$1 AND job_id=$2',[alice.id,cancelled.id])).rowCount,0);
      assert.deepEqual(await matches(a,'CSV',{project_id}),[]);
      await a('POST','memory/items/'+method.id+'/proposal',{expected_version:method.version},409);
      const confirm = item => a('POST','memory/items/'+item.id+'/review',{expected_version:item.version,action:'confirm'});
      const accepted=await confirm(method);
      const failure=await confirm(lesson);
      assert.ok((await matches(a,'CSV',{project_id})).includes(method.content));
      assert.ok((await matches(a,'列名',{project_id})).includes(lesson.content));
      // ICU splits 列名 and 表头 into single characters. Keep a contiguous
      // query phrase, never infer one from two separated, unrelated hits.
      const recall = q => matches(a,q,{project_id});
      assert.deepEqual(await recall('用仪表 CSV 画图前，如何复核列名？'), [lesson.content]);
      assert.deepEqual(new Set(await recall('用仪表 CSV 生成图表时，怎样核对所选数据的列名？')),
        new Set([lesson.content,method.content]));
      assert.deepEqual(await recall('如何检查表头？'), [lesson.content]);
      assert.deepEqual(await recall('表、头、列、名四个字的笔画？'), []);
      assert.deepEqual(await recall('列出同名植物的种类'), []);
      assert.deepEqual(await recall('如何复核新任务？'), []);
      assert.deepEqual(await recall('复核'), []);
      assert.deepEqual(await recall(method.content), [method.content]);
      assert.equal((await a('GET','memory/items/'+method.id+'/reflect')).can_propose,true);
      const proposal=await a('POST','memory/items/'+method.id+'/proposal',{expected_version:accepted.version});
      assert.equal(proposal.workflow.steps.length,3);
      assert.doesNotMatch(JSON.stringify(proposal),/Harness|fixed|api_key|access_token|grant_id/);
      assert.equal((await a('GET',prefix.slice(0,-1))).items.length,0);
      const saved=await a('POST',prefix+'templates',proposal.workflow,201);
      const applied=await run({template_id:saved.id,version:saved.version,parameters:{
        s1_file:file,s2_x:'x',s2_y:secretColumn,s3_style:'bar',s3_limit:10,
      }});
      assert.equal((await waitJob(applied)).status,'succeeded');
      await a('DELETE','memory/items/'+failure.id,{expected_version:failure.version});
      await a('POST','memory/experience',{project_id,job_id:jobs[2].id,event_cursor:results[2].event_cursor},409);
      assert.deepEqual(await matches(a,'列名',{project_id}),[]);
      await a('DELETE','projects/'+project_id+'/documents/'+doc.id);
      assert.deepEqual(await matches(a,'CSV',{project_id}),[]);
      await a('GET','memory/items/'+accepted.id,undefined,404);
      assert.equal(model.state.chatCalls,0);
      assert.equal(model.state.embeddingCalls,2);
    } finally { await stop(); }
  });
});
