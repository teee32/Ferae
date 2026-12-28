import { array, bool, choice, id, integer, nullable, obj, str, timestamp, type ContractMap } from '../api-schema.js';

const mode = choice('workspace', 'container', 'vm');
const module = { ...obj({ name: str, version: str, install: str, verify: str },
  ['name','version','install','verify']), additionalProperties: false };
const manifest = { ...obj({ schema: { type: 'integer', enum: [1] }, mode, modules: { ...array(module), maxItems: 64 } },
  ['schema','mode','modules']), additionalProperties: false };
const files = { type: 'object', additionalProperties: str };
const example = obj({ command: str, files }, ['command','files']);
const recipe = obj({ id: str, label: str, exampleLabel: str, manifest, example },
  ['id','label','exampleLabel','manifest','example']);
const env = obj({ id, target: str, mode, directory: str }, ['id','target','mode']);
const publication = obj({ task_id: id, name: str, sha256: str }, ['task_id','name','sha256']);
const status = obj({ id, state: choice('running','succeeded','failed','cancelled','interrupted'), code: integer, log: str, artifacts: array(str) }, ['state']);
const download = { produces: ['application/octet-stream'], response: { 200: { type: 'string', format: 'binary' } } };
const root = '/projects/:project/execution';
const environment = root + '/environments/:id';
const tasks = environment + '/tasks';
export const executionContracts: ContractMap = {
  ['GET ' + root]: { summary: 'List personal environments and published project results', response: { 200: obj({ enabled: bool, environments: array(env), published: array(publication) }, ['enabled','environments','published']) } },
  ['GET ' + root + '/catalog']: { summary: 'List authorized host references, modules and starter experiment', response: { 200: obj({ targets: array(obj({ ref: str, label: str, access: choice('local','ssh') }, ['ref','label','access'])), template: manifest, extras: array(module), example, recipes: array(recipe) }, ['targets','template','extras','example','recipes']) } },
  ['POST ' + root + '/probe']: { summary: 'Probe host capabilities before choosing a runtime', body: obj({ target: str, directory: str }, ['target']), response: { 200: obj({ python: nullable(str), writable: bool, venv: bool, kvm: bool, tools: array(str), runtimes: array(str), missing: obj({ workspace: array(str), container: array(str), vm: array(str) }, ['workspace','container','vm']) }, ['python','writable','venv','kvm','tools','runtimes','missing']) } },
  ['POST ' + root + '/environments']: { summary: 'Create or attach with a stable client UUID', body: env, response: { 200: env } },
  ['POST ' + environment + '/actions/:action']: { summary: 'attach, lab, stopLab, stop, release or delete', description: 'Only delete requires confirm equal to the environment UUID.', body: obj({ confirm: id }), response: { 200: obj({ manifest: nullable(manifest), url: str, ok: bool }) } },
  ['GET ' + tasks]: { summary: 'Last 100 pinned task revisions', response: { 200: obj({ items: array(obj({ id, kind: choice('apply','submit'), manifest, created_at: timestamp }, ['id','kind','manifest','created_at'])) }, ['items']) } },
  ['POST ' + tasks]: { summary: 'Apply manifest or submit a shell command with a stable task UUID', description: 'Interactive session only. Project rules for linux.apply or linux.submit apply on submission and redelivery.', body: obj({ id, kind: choice('apply','submit'), manifest, command: str, files, requireMode: mode }, ['id','kind','manifest']), response: { 200: status } },
  ['GET ' + tasks + '/:task']: { summary: 'Query status, log tail and artifacts', response: { 200: status } },
  ['POST ' + tasks + '/:task/cancel']: { summary: 'Cancel a running task', response: { 200: status } },
  ['POST ' + tasks + '/:task/retry']: { summary: 'Redeliver identical task input', response: { 200: status } },
  ['GET ' + tasks + '/:task/artifacts/:name']: { summary: 'Download private result', ...download },
  ['POST ' + tasks + '/:task/artifacts/:name/publish']: { summary: 'Publish immutable project copy', description: 'An unqualified copy of a personal experiment. Project rules for environment-snapshot are rechecked before sharing. Use the project run service for verified results.', response: { 200: publication } },
  ['GET ' + root + '/published/:task/:name']: { summary: 'Download project publication', ...download },
};
