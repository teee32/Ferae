import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRecoveryEnvelope, encryptProviderSecret, randomKey } from '../../sdk/client/src/crypto/vault.ts';
import { fixture } from '../domain/database.ts';
import { startResearchModelFixture } from '../research/research-model-fixture.ts';

export async function memoryLab(t) {
  const model = await startResearchModelFixture();
  t.after(model.close);
  process.env.MODEL_ALLOWED_ORIGINS = model.origin;
  const env = await fixture(t, { agentWorker:false,executorWorker:false });
  const { app,db,workspace,owner,member,login } = env;
  const api = await app.listen({ host:'127.0.0.1',port:0 }) + '/api/v1/';
  function caller(headers) {
    return async (method, path, body, status = 200, extra = {}) => {
      const response = await fetch(api+path, { method, headers:{...headers, ...extra, ...(body && {'content-type':'application/json'})},
        body: body ? JSON.stringify(body) : undefined });
      assert.match(response.headers.get('Cache-Control') ?? '', /no-store/);
      const value = await response.json();
      assert.ok([status].flat().includes(response.status), method+' '+path+' returned '+response.status+' '+(value.error?.code ?? ''));
      return value;
    };
  }
  const a = caller(member), b = caller(owner);
  const alice = (await a('GET','auth/me')).user, bob = (await b('GET','auth/me')).user;
  async function another(role = 'member', tenant = workspace) {
    const id = randomUUID();
    await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$3)', [id,tenant,role]);
    return {id,request:caller(await login(id))};
  }
  async function provider(request = a, purpose = 'embedding', scope = 'personal') {
    const key = randomKey(), api_key = 'fixture-'+randomUUID();
    const {user} = await request('GET','auth/me');
    const {envelope} = await createRecoveryEnvelope(key,user.id);
    const vault = await request('POST','vaults',{name:'Memory test',scope,envelopes:[envelope]},201);
    const binding = {protocol:'openai',base_url:model.origin+'/v1',model:'fixture-memory',purpose};
    const secret = await encryptProviderSecret(key,api_key,binding);
    const p = await request('POST','providers',{vault_id:vault.id,name:'Memory',scope,...binding,secret},201);
    const grant = await request('POST','providers/'+p.id+'/grants',{mode:'temporary',api_key},201);
    return { provider_id:p.id, id:grant.revision_id, grant_id:grant.id };
  }
  const project = async (request=a) => (await request('POST','projects',{title:'Study',visibility:'private'},201)).id;
  const item = (request, content, fields={}) => request('POST','memory/items',{content,category:'preference',confirmed:true,...fields},201);
  const agent = (request, name, fields={}) => request('POST','memory/agents',{name,template_key:'science',template_version:'1',...fields},201);
  const enable = (request, fields={}, expected_version=0) => request('PATCH','memory/settings',{expected_version,enabled:true,...fields});
  const matches = async (request, q, fields={}) => (await request('POST','memory/recall',{q,...fields})).items.map(h=>h.item.content);
  return { ...env,api,model,a,b,alice,bob,caller,another,provider,project,item,agent,enable,matches };
}
