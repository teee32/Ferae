import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from '../domain/database.ts';
import { connectReading } from '../../domain-sdk/reading.ts';
import { linuxToolCost, toolResources } from '../../server/scheduling/external.ts';

test('a trusted tool may request capacity but cannot supply priority or unbounded resources', () => {
  const cost = linuxToolCost('ngspice');
  assert.deepEqual(cost,{cpuCores:1,memoryMb:256,gpuMemoryMb:0,ioSlots:1,childSlots:1});
  assert.ok(Object.isFrozen(cost));
  assert.equal(linuxToolCost('python',{cpu_cores:3}).cpuCores,3);
  for (const bad of [{priority:'foreground'},{cpu_cores:0},{cpu_cores:1.3},{memory_mb:-1},
    {gpu_memory_mb:Infinity},{io_class:'priority'}]) assert.ok(!toolResources.safeParse(bad).success);
});

test('tool admission survives worker replacement, lost acknowledgements and cancellation across projects', {
  skip:process.env.FERAE_INTEGRATION_TESTS!=='1', timeout:30000,
},async t => {
  const settings = { FERAE_LOCAL_CPU_CORES:'1', FERAE_LOCAL_MEMORY_MB:'256',
    FERAE_LOCAL_CHILD_SLOTS:'1', FERAE_LOCAL_GPU_MEMORY_MB:'0' };
  const original = {...process.env};
  Object.assign(process.env,settings);
  t.after(()=>{for (const k of Object.keys(settings)) {
    if (original[k]===undefined) delete process.env[k]; else process.env[k]=original[k];
  }});
  const {owner,db,workspace,app}=await fixture(t);
  const api=(await app.listen({host:'127.0.0.1',port:0}))+'/api/v1';
  const {submitRun}=await import('../../server/runs/store.ts');
  const {startExecutors,processRun}=await import('../../server/runs/executor.ts');
  const {activeBudget}=await import('../../server/scheduling/budget.ts');
  const actor=(await db.query("SELECT id,workspace_id,name,role FROM users WHERE workspace_id=$1 AND role='owner'",[workspace])).rows[0];
  const plans=[];
  for(const name of ['one','two','gpu']) {
    const project=await app.inject({method:'POST',url:'/api/v1/projects',headers:owner,payload:{title:name,visibility:'private'}});
    assert.equal(project.statusCode,201);
    const project_id=project.json().id;
    const client=connectReading({api,project_id,headers:owner});
    const input=await client.save({kind:'json'},'{}');
    const tool={tool:name,version:'1',environment:'local'};
    const counts={submitted:0,lookups:0,cancels:0};
    const adapter={...tool,idempotent:false,binding:{project_id,user_id:actor.id},
      resources:linuxToolCost('ngspice',name==='gpu'?{gpu_memory_mb:1}:{}),enabled:()=>true,
      async submit(){
        counts.submitted++;
        // One acknowledgement is lost. Lookup after restart must not allocate another solver.
        if (counts.submitted===1) throw Error('lost acknowledgement');
        return {status:'running'};
      },
      async lookup(){counts.lookups++;return {status:'running'};},
      async cancel(){counts.cancels++},
    };
    const params={...tool,project_id,kind:'json',input_version_ids:[input.id],
      resources:{cpu_cores:0,priority:'foreground'}};
    const key=randomUUID();
    const run=await submitRun(actor,params,key,[adapter]);
    assert.ok(!Object.hasOwn(run.input,'resources'));
    assert.equal((await submitRun(actor,params,key,[adapter])).id,run.id);
    plans.push({client,id:run.id,adapter,counts});
  }
  const [left,right,oversize]=plans;
  assert.deepEqual(await Promise.all([processRun(left.adapter),processRun(right.adapter)]),[true,true]);
  const active=plans.find(p=>p.counts.submitted);
  const waiting=active===left?right:left;
  assert.ok(active);
  assert.equal(active.counts.submitted,1);
  assert.equal(waiting.counts.submitted,0);
  const deferred=await waiting.client.task(waiting.id);
  assert.equal(deferred.stage,'waiting_resources');
  assert.equal(deferred.submit_reservations,0);
  assert.equal((await active.client.task(active.id)).status,'unknown');
  assert.equal((await activeBudget(db)).childSlots,1);
  assert.equal(await processRun(oversize.adapter),true);
  assert.equal((await oversize.client.task(oversize.id)).error_code,'resource_unavailable');
  assert.equal(oversize.counts.submitted,0);
  const until=AbortSignal.timeout(12000);
  const eventually=async predicate=>{while(!await predicate()) await delay(30,undefined,{signal:until});};
  // A replacement loop uses the saved reservation, even for an unknown external state.
  let stop=startExecutors([{...active.adapter}]);
  try { await eventually(()=>active.counts.lookups===1); } finally { await stop(); }
  assert.equal(active.counts.submitted,1);
  await active.client.cancel(active.id);
  assert.equal((await activeBudget(db)).childSlots,1);
  stop=startExecutors([active.adapter,waiting.adapter]);
  try {
    await eventually(()=>waiting.counts.submitted>0);
    assert.equal(active.counts.cancels,1);
    assert.equal(waiting.counts.submitted,1);
    assert.equal((await activeBudget(db)).cpuCores,1);
    await waiting.client.cancel(waiting.id);
    await eventually(async()=>!(await activeBudget(db)).childSlots);
    assert.equal(waiting.counts.cancels,1);
    for (const p of [left,right]) {
      assert.equal((await p.client.task(p.id)).status,'cancelled');
      assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1',[p.id])).rowCount,0);
    }
    assert.equal((await db.query('SELECT 1 FROM local_execution_reservations')).rowCount,0);
  } finally {await stop();}
});
