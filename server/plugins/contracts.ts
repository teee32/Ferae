import { domain, array, bool, choice, id, integer, list, nullable, obj, str, version, type ContractMap } from '../api-schema.js';

const format = choice('agent-plugin','claude-plugin','agent-skill');
const skill = obj({name:str,description:str,invocation:choice('model','user','both'),arguments:array(str),argument_hint:nullable(str)},['name','description','invocation']);
const runtimes = choice('bubblewrap','workspace','container','vm');
const execution = obj({
  schema_version:integer,network:choice('none'),diagnostics:array(obj({code:str,path:str},['code','path'])),
  tools:array(obj({name:str,runtime:choice('python','node','sh','cli'),entry:str,args:array(str),inputs:array(str),
    outputs:array(str),dependencies:array(obj({name:str,version:str,path:str,sha256:str},['name','version','path','sha256'])),
    timeout_ms:integer,stdio:bool},['name','runtime','entry','args','inputs','outputs','dependencies','timeout_ms','stdio'])),
},['schema_version','network','tools','diagnostics']);
const model = obj({execution,domain,format,name:str,version:nullable(str),description:str,skills:array(skill),tool_servers:array(obj()),requested_hosts:array(str),
  config_fields:array(obj()),diagnostics:array(obj({level:str,code:str,path:str})),unsupported:array(obj({kind:str,path:str,reason:str}))});
const summary = {id,name:str,format,digest:str,bytes:integer};
const pkg = obj({...summary,model,files:array(obj({path:str,size:integer,sha256:str}))},['id','name','format','digest','model','files']);
const serverGrant = obj({enabled:bool,tools:array(str),idempotent_tools:array(str),
  auth:obj({header:choice('Authorization','x-api-key'),scheme:choice('Bearer','')},['header','scheme']),
  limits:obj({call_timeout_ms:integer,max_output_bytes:integer,max_calls_per_task:integer})},['enabled']);
const permissions = {execution:obj({tools:array(str),environments:array(runtimes)},['tools','environments']),frontend:obj({sha256:str,tools:array(str)},['sha256','tools']),domain:bool,skills:array(str),servers:{type:'object',additionalProperties:serverGrant},scripts:bool,egress_hosts:array(str)};
const tool = obj({server:str,name:str,origin:str,description:str,inputSchema:obj(),outputSchema:obj()},['server','name','origin','description','inputSchema']);
const ciphertext = obj({version:integer,iv:str,ciphertext:str},['version','iv','ciphertext']);
const ok = obj({ok:bool},['ok']);
const installation = obj({frontend_enabled:bool,domain,id,package_id:id,slug:str,version,grant_revision:integer,permissions:obj(permissions),skills:array(skill),tools:array(tool),secret_ready:{type:'object',additionalProperties:bool},
  state:choice('staged','approved','ready','enabled','disabled','removed'),catalog_digest:nullable(str),server_status:obj()},['id','slug','version','state','skills']);
const update = {body:obj({version},['version']),response:{200:installation,503:obj()}};
export const pluginContracts:ContractMap = {
  'GET /plugin-capabilities':{summary:'Check operator switches and optional services',response:{200:obj({
    enabled:bool,protocol:integer,formats:array(format),can_manage:bool,environments:array(runtimes),programs:array(str),runner:str,egress:bool,l0:bool,l1:bool,l2:bool,limits:obj()
  },['enabled','protocol','formats','can_manage','runner','l0','l1','l2'])}},
  'POST /plugin-packages':{summary:'Validate and archive a ZIP, tar.gz or SKILL.md without executing files',consumes:['multipart/form-data'],
    querystring:obj({format}),body:obj({file:{type:'string',format:'binary'}},['file']),response:{201:pkg}},
  'POST /plugin-packages/mcp':{summary:'Stage fixed HTTPS MCP server declarations for review',
    body:obj({name:str,mcpServers:{type:'object',additionalProperties:obj({type:choice('http','streamable-http'),url:str,headers:obj()},['type','url'])}},['name','mcpServers']),response:{201:pkg}},
  'GET /plugins/:id/secrets/:server':{summary:'Read workspace vault ciphertext for reauthorization',response:{200:obj({vault_id:id,ciphertext},['vault_id','ciphertext'])}},
  'PUT /plugins/:id/secrets/:server':{summary:'Bind a temporary or sealed execution copy to one installation and server',
    body:obj({version,vault_id:id,ciphertext,mode:choice('temporary','full'),ttl_seconds:integer,api_key:{...str,writeOnly:true}},
      ['version','vault_id','ciphertext','mode','api_key']),response:{200:ok}},
  'DELETE /plugins/:id/secrets/:server':{summary:'Remove a workspace tool binding and revoke its execution grant',body:obj({version},['version']),response:{200:ok}},
  'GET /plugin-packages':{summary:'List uploaded packages for review',response:{200:list(obj(summary))}},
  'GET /plugin-packages/:id':{summary:'Inspect normalized package and diagnostics',response:{200:pkg}},
  'GET /plugin-packages/:id/files/*':{summary:'Read one verified file as inert text',response:{200:obj({text:str},['text'])}},
  'POST /plugins':{summary:'Stage a package with no privileges',body:obj({package_id:id},['package_id']),response:{201:installation}},
  'GET /plugins':{summary:'List enabled grants for members or all installations for managers',response:{200:list(installation)}},
  'GET /plugins/:id':{summary:'Read scoped installation details',response:{200:installation}},
  'PUT /plugins/:id/grant':{...update,summary:'Replace exact component permissions',body:obj({version,...permissions},['version','skills'])},
  'GET /plugins/:id/tools':{summary:'Review pinned tool descriptions and schemas',response:{200:obj({items:array(tool),catalog_digest:nullable(str)})}},
  'POST /plugins/:id/prepare':{...update,summary:'Prepare selected tool servers'},
  'POST /plugins/:id/prepare/cancel':{...update,summary:'Cancel preparation'},
  'POST /plugins/:id/refresh':{...update,summary:'Check catalog for drift'},
  'POST /plugins/:id/enable':{...update,summary:'Confirm a reviewed catalog and atomically replace the expected active installation',
    body:obj({version,catalog_digest:str,expected_active:nullable(obj({id,version},['id','version']))},['version','catalog_digest'])},
  'POST /plugins/:id/disable':{...update,summary:'Revoke a currently enabled installation'},
  'DELETE /plugins/:id':{...update,summary:'Tombstone an installation and erase secrets'},
};
