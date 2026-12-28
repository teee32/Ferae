import { array, bool, choice, error, id, integer, nullable, obj, str, timestamp, version, type ContractMap, type JsonSchema } from '../api-schema.js';

function required(fields: Record<string, JsonSchema>) { return obj(fields, Object.keys(fields)); }
const channel = choice('manual', 'workspace', 'agent');
const pin = { artifact_id: id, version_id: id };
const revision = { ...pin, version, sha256: str };
const outcome = choice('unchanged', 'published', 'conflict');
const receipt = required({ ...revision, outcome, head: version });
const upload = { filename: str, content_base64: { type: 'string', format: 'byte' } };
const handoff = required({ id, artifact_id: id, base_version: version, base_sha256: str, channel, environment_id: nullable(str),
  location: nullable(str), result_version: nullable(version), outcome: nullable(outcome), created_at: timestamp });
const changes = array(choice('code', 'text', 'outputs', 'metadata', 'attachments', 'structure', 'serialization'));
const item = required({ ...revision, filename: str, stale: bool });
const entry = required({ ...revision, base_version: nullable(version), channel, conflict: bool, changes, created_at: timestamp });

const range = { start: integer, end: integer };
const target = { kind: str, object_id: str };
const context = required({ ...pin, objects: array(required({ ...target, ...range })),
  boundaries: array(required({ ...target, version_id: id, id, locations: array(required(range)), status: choice('protected','needs_confirmation') })) });

export const nativeContracts: ContractMap = {
  'GET /native-sources/:id/edit-context': { summary: 'Read current private source protections', response: { 200: context } },
  'POST /native-sources/:id/edit-boundaries': { summary: 'Protect or relocate an object for all agent handoffs',
    body: obj({ ...target, id, version_id: id }, ['kind','object_id','version_id']), response: { 200: context } },
  'DELETE /native-sources/:id/edit-boundaries/:boundaryId': { summary: 'Remove a private source protection', response: { 200: context } },
  'GET /native-sources': { summary: 'List private project sources and pending downstream reruns',
    querystring: required({ project_id: id }), response: { 200: required({ items: array(item), execution: bool, environment_id: nullable(str) }) } },
  'POST /native-sources': { summary: 'Create an immutable source with pinned inputs',
    body: obj({ ...upload, project_id: id, inputs: array(required(pin)), channel: choice('manual','agent') },
      ['filename', 'content_base64', 'project_id', 'channel']), response: { 200: required(revision), 422: error } },
  'POST /native-sources/agent': { summary: 'Use the authorized project model to generate or patch a pinned source',
    body: required({ project_id: id, instruction: str, target: { oneOf: [required({ filename: str }), required({ artifact_id: id, version })] } }),
    response: { 200: receipt, 422: error } },
  'GET /native-sources/:id': { summary: 'Read immutable history and recover handoffs after disconnect',
    response: { 200: required({ id, project_id: id, filename: str, head: version, versions: array(entry), handoffs: array(handoff),
      inputs: array(required({ ...pin, version, filename: str })) }) } },
  'GET /native-sources/:id/versions/:version': { summary: 'Download exact source bytes by version number',
    produces: ['application/octet-stream'], response: { 200: { type: 'string', format: 'binary', headers: {
      'Content-Disposition': { ...str, description: '下载时使用的 UTF-8 文件名。' },
      'X-Version-Id': { ...id, description: '与指定版本号对应的不可变版本 ID。' },
      'X-Source-SHA256': { ...str, pattern: '^[a-f0-9]{64}$', description: '返回的源文件字节的 SHA-256 小写十六进制摘要。' },
    } } } },
  'POST /native-sources/:id/handoffs': { summary: 'Record a pinned checkout before editing',
    body: obj({ version, channel, execution_id: id }, ['version', 'channel']), response: { 200: handoff } },
  'GET /native-sources/:id/handoffs/:session/save': { summary: 'Inspect stable workspace save without publishing',
    response: { 200: required({ sha256: str, changes, bytes: integer }), 422: error } },
  'POST /native-sources/:id/handoffs/:session/return': { summary: 'Upload edited bytes or accept a matching save. Conflict retains both versions.',
    body: { oneOf: [required(upload), required({ sha256: str })] }, response: { 200: receipt, 422: error } },
};
