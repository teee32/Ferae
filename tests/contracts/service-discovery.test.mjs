import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { capabilityProject } from './capability-project.mjs';

const publicPath = '/system/capabilities';
const origin = 'http://localhost:44225';
process.env.FERAE_CLIENT_ORIGINS = origin;

test('bootstrap discovery has no private catalog or storage dependency', {
  skip: process.env.FERAE_INTEGRATION_TESTS === '1',
}, async t => {
  const { createApp } = await import('../../server/app.ts');
  const app = await createApp({ logger:false });
  t.after(() => app.close());
  const response = await app.inject({ url: '/api/v1' + publicPath, headers: { origin } });
  assert.equal(response.headers['access-control-allow-origin'],origin);
  assert.match(response.headers['cache-control'],/private, no-store/);
  const meta = response.json();
  assert.equal(meta.product,'Ferae');
  assert.equal(meta.scope,'anonymous');
  assert.match(meta.version,/^\d+\.\d+\.\d+/);
  assert.deepEqual(meta.api_versions,['v1']);
  assert.ok(meta.files.some(file=>file.extension==='.docx' && file.format==='office'));
  assert.ok(meta.uploads.chunk_bytes > 0);
  assert.deepEqual(Object.keys(meta).sort(),['product','version','api_versions','contract_version','scope','modules','files','uploads','events','links','memory'].sort());
  assert.equal(meta.links.memory,'/api/v1/memory/settings');
  // Only the public feature descriptor can appear before authentication.
  assert.deepEqual(meta.memory,{
    available:true,default_enabled:false,
    scopes:['user','agent','project','agent_project','shared'],modes:['off','auto','selected'],
    tools:['retain','recall','reflect','forget','update_memory'],export_formats:['ferae.memory.v1'],
  });
  assert.equal((await app.inject({url:meta.links.memory})).statusCode,401);
  const denied = await app.inject({ url: '/api/v1' + publicPath + '?project_id=' + randomUUID() });
  assert.equal(denied.statusCode,401);
  const invalid = await app.inject({ url: '/api/v1/auth/login/options',method:'POST',headers:{origin:'http://localhost:44226'} });
  assert.equal(invalid.statusCode,403);
  assert.equal(invalid.headers['access-control-allow-origin'],undefined);
});

test('project discovery filters provider grants, executor aliases, roles and environments without dispatching work', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const endpoint = 'http://127.0.0.1:14722';
  process.env.MODEL_ALLOWED_ORIGINS = endpoint;
  const environment = randomUUID();
  const { db,app,project,owner,editor,outsider,api } = await capabilityProject(t, ({ project, owner }) => ({
    executorWorker: false,
    executors: [{ tool: 'solver', version: '1', environment: 'lab', enabled: () => true,
      binding: { user_id:owner.id,project_id:project,environment_id:environment } }],
  }));
  await db.query("UPDATE users SET role='admin' WHERE id=$1",[outsider.id]);
  await db.query("INSERT INTO research_environments(id,owner_id,project_id,target,mode) VALUES($1,$2,$3,'private-host','workspace')",
    [environment,owner.id,project]);
  const base = publicPath + '?project_id=' + project;
  const own = () => api(owner,base,undefined,200,{origin});
  const list = await own();
  assert.deepEqual(list.uploads,await api(owner,'/uploads/capabilities'));
  assert.equal(list.project.can_manage,true);
  assert.deepEqual(list.project.environments,[{id:environment,mode:'workspace'}]);
  assert.deepEqual(list.account.tools,(await api(owner,'/run-tools?project_id=' + project)).items);
  assert.equal(list.account.tools[0].tool,'solver');
  assert.ok(!JSON.stringify(list).includes('private-host'));
  assert.equal((await api(owner,publicPath)).account.tools.length,0);
  await api(outsider,base,undefined,404);
  const another = await api(editor,base);
  assert.equal(another.project.can_write,true);
  assert.equal(another.project.can_manage,false);
  assert.deepEqual(another.project.environments,[]);
  assert.deepEqual(another.account.tools,[]);
  await db.query("UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2",[project,editor.id]);
  const viewer = await api(editor,base);
  assert.equal(viewer.account.can_upload,false);
  assert.equal(viewer.project.can_write,false);
  assert.ok(viewer.account.workflow_tools.every(tool=>!tool.available));
  await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[project,editor.id]);
  await api(editor,base,undefined,404);
  const cipher = () => ({version:1,iv:randomBytes(12).toString('base64url'),ciphertext:randomBytes(48).toString('base64url')});
  const vault = await api(owner,'/vaults',{name:'private',scope:'personal',envelopes:[
    {id:randomUUID(),kind:'recovery',user_id:owner.id,...cipher()},
  ]},201);
  const provider = await api(owner,'/providers',{vault_id:vault.id,name:'Personal profile',scope:'personal',
    protocol:'openai',purpose:'chat',base_url:endpoint,model:'local',secret:cipher()},201);
  assert.equal((await own()).account.providers[0].execution,'grant_required');
  const token = randomUUID();
  const grant = await api(owner,'/providers/' + provider.id + '/grants',{mode:'temporary',api_key:token},201);
  const granted = await own();
  assert.equal(granted.account.providers[0].execution,'authorized');
  const json = JSON.stringify(granted);
  for (const forbidden of [token,grant.id,endpoint,'ciphertext','base_url','encrypted_key']) assert.ok(!json.includes(forbidden));
  assert.deepEqual((await api(outsider,publicPath)).account.providers,[]);
  await api(owner,'/grants/' + grant.id,undefined,200,{},'DELETE');
  assert.equal((await own()).account.providers[0].execution,'grant_required');
  const login = await app.inject({method:'POST',url:'/api/v1/auth/login/options',payload:{},headers:{origin}});
  assert.equal(login.statusCode,200);
  assert.equal(login.headers['access-control-allow-origin'],origin);
  const { config } = await import('../../server/config.ts');
  const invalid = await app.inject({method:'POST',url:'/api/v1/auth/login/verify',headers:{
    origin:config.publicOrigin, cookie:login.headers['set-cookie'].split(';')[0],
  },payload:{challenge_id:login.json().challenge_id,response:{}}});
  assert.equal(invalid.json().error.code,'CHALLENGE_INVALID');
});
