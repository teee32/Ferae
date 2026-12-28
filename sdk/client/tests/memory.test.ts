import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { createFeraeClient, type MemoryChange, type MemoryRequest } from '../src/index.js';

const id = randomUUID(), project = randomUUID(), agent = randomUUID(), account = randomUUID();
const pin = {id,version:7};
const note = {...pin,agent_id:agent,project_id:project,sharing_version:3,content:'Displayed note'};
const root = '/api/v1/memory';
const change:MemoryChange = {tool:'update_memory',agent_id:agent,project_id:project,item:pin,content:'Reviewed change'};
const preview = {tool:'update_memory',item:pin,approval_required:true,settings_version:4};

type Call = {path:string;body:unknown;key?:string|null;method:string;cursor:string|null};
function fixture(t:TestContext) {
  const calls:Call[] = [];
  let token = randomUUID();
  const server: {handle:(call:Call)=>Response} = {handle:()=>Response.json(note)};
  const client = createFeraeClient({baseUrl:'https://sdk.example',async fetch(request) {
    const {pathname,search} = new URL(request.url);
    if (pathname==='/api/v1/auth/me') return Response.json({user:{id:account},csrf_token:token});
    assert.equal(request.headers.get('x-csrf-token'),token);
    const call = {path:pathname+search,method:request.method,body:request.body ? await request.json() : undefined,
      key:request.headers.get('idempotency-key'),cursor:request.headers.get('last-event-id')};
    calls.push(call);
    return server.handle(call);
  }});
  t.after(client.close);
  return {client,calls,server,switchSession:async()=>{
    token=randomUUID();
    await assert.rejects(client.auth.me(),{code:'SESSION_CHANGED'});
    await client.auth.me();
  }};
}

test('memory is session-bound and uses version pins, never stale projection permissions or full objects',async t=>{
  const {client,calls} = fixture(t);
  const m = client.memory;
  assert.throws(()=>m.settings());
  await client.auth.me();
  const row = await m.get(id);
  assert.deepEqual(m.select([row],agent),{mode:'selected',items:[pin],agent_id:agent});
  await m.share(row);
  await m.withdraw(row);
  await m.confirm(row,{id:agent,version:8});
  await m.reject(row);
  await m.forget(row);
  await m.versions(id,5);
  await m.ownership(agent);
  await m.uses('agent_job',id);
  assert.deepEqual(calls.slice(1,6).map(c=>c.body),[
    {action:'share',expected_version:7,expected_sharing_version:3,provider_revision_ids:[]},
    {action:'withdraw',expected_version:7,expected_sharing_version:3},
    {action:'confirm',expected_version:7,replace:{id:agent,version:8}},
    {action:'reject',expected_version:7},{expected_version:7},
  ]);
  assert.equal(calls[5]?.method,'DELETE');
  assert.deepEqual(calls.slice(6).map(c=>c.path),[
    root+'/items/'+id+'/versions?before=5',root+'/ownership?after='+agent,root+'/uses/agent_job/'+id,
  ]);
  assert.throws(()=>m.share({...note,sharing_version:null}));
  assert.throws(()=>m.get('..'));
  assert.throws(()=>m.ownership('../projects'));
});

test('trusted review is separate from the tool and binds scope, decision, content and session',async t=>{
  const {client,calls,server,switchSession} = fixture(t);
  await client.auth.me();
  server.handle = call => Response.json(call.path.endsWith('/tools') ? preview : note);
  const m = client.memory;
  assert.equal(await m.approveTool(change,()=>false),null);
  assert.equal(calls.length,2);
  await m.approveTool(change,({current,request})=>{
    assert.deepEqual(current,note);
    assert.deepEqual(request,change);
    request.item.version = 8;
    return true;
  });
  assert.equal(calls.at(-1)?.path,root+'/tools/approve');
  assert.deepEqual(calls.at(-1)?.body,{request:change,approved:true,settings_version:4});
  await assert.rejects(m.approveTool(change,async()=>{await switchSession();return true;}),{name:'AbortError'});
  assert.equal(calls.filter(c=>c.path.endsWith('/approve')).length,1);
  server.handle = c => Response.json(c.path.endsWith('/tools') ? preview : {...note,version:10});
  await assert.rejects(m.approveTool(change,()=>assert.fail('stale change')),{code:'memory_conflict'});
});

test('approval compares canonical IDs, never a different item, project or agent',async t=>{
  const {client,calls,server} = fixture(t);
  await client.auth.me();
  server.handle = c => Response.json(c.path.endsWith('/tools') ? preview : note);
  const input = {...change,item:{...pin,id:id.toUpperCase()},agent_id:agent.toUpperCase(),project_id:project.toUpperCase()};
  const original = structuredClone(input);
  await client.memory.approveTool(input,({request})=>{
    assert.deepEqual(request,change);
    return true;
  });
  assert.deepEqual(input,original);
  assert.deepEqual(calls[0]?.body,change);
  for (const other of [{id:randomUUID()}, {agent_id:randomUUID()}, {project_id:randomUUID()}]) {
    server.handle = c => Response.json(c.path.endsWith('/tools') ? preview : {...note,...other});
    await assert.rejects(client.memory.approveTool(input,()=>assert.fail('scope changed')),{code:'memory_conflict'});
  }
  assert.equal(calls.filter(c=>c.path.endsWith('/approve')).length,1);
});

test('maintenance events require an exact decimal cursor even if both copies are missing or invalid',async t=>{
  const {client,server} = fixture(t);
  await client.auth.me();
  for (const cursor of [undefined,'','not-a-cursor','12345678901234567890']) {
    const header = cursor===undefined ? '' : 'id: '+cursor+'\n';
    const snapshot = {id,event_cursor:cursor,status:'succeeded'};
    server.handle = ()=>new Response(header+'event: memory_job\ndata: '+JSON.stringify(snapshot)+'\n\n',
      {headers:{'content-type':'text/event-stream'}});
    await assert.rejects(client.memory.waitForJob(id),{code:'invalid_snapshot'});
  }
});

test('maintenance snapshots preserve exact cursors, expose failed terminals and never submit during resume',async t=>{
  const {client,calls,server} = fixture(t);
  await client.auth.me();
  const m=client.memory;
  const key = randomUUID(), cursor='9007199254740993';
  await m.organize({key});
  assert.equal(calls[0]?.key,key);
  assert.deepEqual(calls[0]?.body,{kind:'organize'});
  assert.throws(()=>m.organize({key:'space key'}));
  const stream = (value:unknown) => new Response('id: '+cursor+'\nevent: memory_job\ndata: '+JSON.stringify(value)+
    '\n\nevent: complete\ndata: {}\n\n',{headers:{'content-type':'text/event-stream'}});
  server.handle = ()=>stream({event_cursor:cursor,id,status:'failed',error_code:'memory_processing_failed'});
  assert.equal((await m.waitForJob(id,{cursor:'9007199254740992'})).status,'failed');
  assert.equal(calls[1]?.cursor,'9007199254740992');
  server.handle = ()=>stream({event_cursor:cursor,id:agent,status:'succeeded'});
  await assert.rejects(m.waitForJob(id),{code:'invalid_snapshot'});
  assert.equal(calls.filter(c=>c.method==='POST').length,1);
});

test('project clients retain workflow memory and pass the optional selection to answers, messages and compaction',async t=>{
  const {client,server,calls} = fixture(t);
  await client.auth.me();
  const reading = client.project(project);
  assert.equal(typeof reading.memory.propose,'function');
  server.handle = call=>Response.json(call.method==='GET'?{thread:{id,project_id:project}}:{});
  const memory:MemoryRequest = {mode:'off'};
  await reading.ask('Original');
  await reading.ask('Temporary',{memory});
  await reading.sendMessage(id,{question:'Another',memory});
  await reading.compactThread(id,{memory});
  const posts = calls.filter(c=>c.method==='POST').map(c=>c.body as {memory?:MemoryRequest});
  assert.ok(!Object.hasOwn(posts[0]!, 'memory'));
  for (const body of posts.slice(1)) assert.deepEqual(body.memory,memory);
  assert.equal(posts.length,4);
});
