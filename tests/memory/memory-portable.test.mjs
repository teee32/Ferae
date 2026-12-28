import assert from 'node:assert/strict';
import test from 'node:test';
import { memoryLab } from './memory-fixture.mjs';

test('portable data, Agent tools and erasure use distinct owner actions', {
  skip:process.env.FERAE_INTEGRATION_TESTS!=='1',timeout:120_000,
},async t=>{
  const {a,b,api,member,enable,agent,item,project,matches,alice,db,model} = await memoryLab(t);
  const original = await agent(a,'Editor');
  const target = await agent(a,'Reviewer');
  const agent_id = original.id;
  const pin = ({id,version})=>({id,version});
  const primary = await item(a,'Always answer in French',{agent_id,slot:'language'});
  const project_id = await project();
  const scope = {agent_id,project_id};
  const scoped = await item(a,'Graphite calibration method',{...scope,category:'method'});
  const call = (input,code) => a('POST','memory/tools',{agent_id,...input},code);
  const approve = (request,settings_version,code) => a('POST','memory/tools/approve',{request,settings_version,approved:true},code);
  const inspect = id => a('GET','memory/items/'+id);
  await t.test('an export is one scope and excludes restricted material and permissions',async()=>{
    await item(a,'Unpublished speculation',{agent_id,category:'hypothesis'});
    await item(a,'Offline data only',{agent_id,category:'method',policy:'local'});
    const page = await a('POST','memory/export',{agent_id});
    assert.equal(page.next_after,null);
    const {bundle} = page;
    assert.deepEqual(bundle.agent,{name:'Editor',role:original.role,template_key:'science',template_version:'1'});
    assert.deepEqual(bundle.items,[{content:primary.content,category:'preference',importance:3,expires_at:null,slot:'language'}]);
    assert.equal(bundle.project_id,null);
    assert.equal(bundle.format,'ferae.memory.v1');
    assert.equal(JSON.stringify(bundle).includes(agent_id),false);
    await b('POST','memory/export',{agent_id},404);
    await b('POST','memory/import',{bundle,agent_id},404);
    await a('POST','memory/import',{bundle},400);
    for(const addition of [{user_id:alice.id},{policy:'auto'},{confirmed:true},{source:{kind:'manual'}}])
      await a('POST','memory/import',{agent_id:target.id,bundle:{...bundle,items:[{...bundle.items[0],...addition}]}},400);
    await a('POST','memory/import',{agent_id:target.id,bundle:{...bundle,items:[...bundle.items,
      {...bundle.items[0],content:'session=synthetic'}]}},400);
    assert.equal((await a('POST','memory/stats',{agent_id:target.id})).total,0);
    const send = () => a('POST','memory/import',{bundle,agent_id:target.id});
    const result = await send();
    assert.equal(result.created.length,1);
    assert.deepEqual(await send(),{created:[],duplicates:1});
    const saved = await inspect(result.created[0].id);
    assert.equal(saved.agent_id,target.id);
    assert.equal(saved.status,'pending');
    assert.equal(saved.policy,'selected');
    assert.equal(saved.origin,'import');
    assert.equal(saved.share,null);
    assert.equal(saved.indexed,false);
    assert.deepEqual(saved.source,{kind:'import'});
    const scopedPage = await a('POST','memory/export',scope);
    assert.equal(scopedPage.bundle.project_id,project_id);
    assert.equal(scopedPage.bundle.items[0].content,scoped.content);
    const theirs = await agent(b,'Editor');
    await b('POST','memory/import',{bundle:scopedPage.bundle,agent_id:theirs.id},404);
  });
  await t.test('tools never inherit direct model or execution permission, and retain creates a pending observation',async()=>{
    const draft = {tool:'retain',content:'Graphite review procedure',category:'method'};
    await call(draft,409);
    await enable(a);
    await call({...draft,confirmed:true},400);
    for (const cookie of ['ferae_session', 'ferae_challenge', 'ferae_session', 'ferae_challenge']) {
      await call({ ...draft, content: cookie + '=synthetic' }, 400);
    }
    const response = await fetch(api+'memory/tools',{method:'POST',headers:{
      'content-type':'application/json',origin:member.origin,authorization:'Bearer synthetic'},
    body:JSON.stringify({...draft,agent_id})});
    assert.ok([401,403].includes(response.status));
    await b('POST','memory/tools',{...draft,agent_id},404);
    const result = await call(draft);
    assert.equal(result.status,'pending');
    const saved = await inspect(result.item.id);
    assert.equal(saved.origin,'agent');
    assert.equal(saved.policy,'selected');
    assert.equal(saved.agent_id,agent_id);
    assert.equal(saved.share,null);
    const selected = await call({tool:'recall',q:'Graphite'});
    assert.deepEqual(selected.items,[{...pin(primary),reason:'preference'}]);
    assert.equal(JSON.stringify(selected).includes(primary.content),false);
    const reflected = await call({tool:'reflect',item:pin(primary)});
    assert.equal(reflected.can_propose,false);
    assert.equal(reflected.occurrences,1);
    assert.deepEqual(await matches(a,'Graphite',{agent_id:target.id}),[]);
    for(const tool of ['reflect','forget','update_memory']){
      const request = {tool,item:pin(primary),...tool==='update_memory' && {content:'updated'}};
      await call({...request,agent_id:target.id},404);
      await call({...request,project_id},404);
      await call({...request,item:pin(saved)},404);
    }
    assert.equal(model.state.chatCalls,0);
    assert.equal((await db.query('SELECT FROM model_usage')).rowCount,0);
  });
  await t.test('a tool cannot approve itself, and stale settings and versions cannot authorize a delayed edit or erasure',async()=>{
    const edit = {tool:'update_memory',agent_id,item:pin(primary),content:'I prefer Swedish'};
    await call({...edit,approved:true},400);
    const preview = await call(edit);
    assert.equal(preview.approval_required,true);
    assert.equal((await inspect(primary.id)).content,primary.content);
    await enable(a,{token_budget:400},1);
    await approve(edit,preview.settings_version,409);
    const revision = await call(edit);
    await approve({...edit,agent_id:target.id},revision.settings_version,404);
    const result = await approve(edit,revision.settings_version);
    await approve(edit,revision.settings_version,409);
    const updated = await inspect(result.item.id);
    assert.equal(updated.content,edit.content);
    assert.equal(updated.policy,'selected');
    const request = {tool:'forget',item:pin(updated),agent_id};
    const remove = await call(request);
    assert.equal(remove.approval_required,true);
    assert.equal((await inspect(updated.id)).version,updated.version);
    await a('POST','memory/tools/approve',{request,settings_version:remove.settings_version,approved:false},400);
    assert.equal((await approve(request,remove.settings_version)).status,'forgotten');
    await a('GET','memory/items/'+updated.id,undefined,404);
    await approve(request,remove.settings_version,404);
  });
  await t.test('an inaccessible former member can erase a record with an opaque handle',async()=>{
    const id = await project(b);
    await b('POST','projects/'+id+'/members',{user_id:alice.id,role:'viewer'});
    const note = await item(a,'Personal hypothesis',{project_id:id,category:'observation'});
    await b('DELETE','projects/'+id+'/members/'+alice.id);
    await a('GET','memory/items/'+note.id,undefined,404);
    const result = await a('GET','memory/ownership');
    assert.deepEqual(result.items.find(r=>r.id===note.id),pin(note));
    assert.equal(JSON.stringify(result).includes(id),false);
    assert.ok(!(await b('GET','memory/ownership')).items.some(r=>r.id===note.id));
    await a('DELETE','memory/items/'+note.id,{expected_version:note.version});
    assert.ok(!(await a('GET','memory/ownership')).items.some(r=>r.id===note.id));
  });
});
