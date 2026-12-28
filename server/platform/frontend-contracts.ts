import { array, bool, choice, id, integer, nullable, obj, str, type ContractMap, type JsonSchema } from '../api-schema.js';
import { runSchema, versionSchema } from '../runs/contracts.js';

const all = (fields: Record<string, JsonSchema>) => obj(fields, Object.keys(fields));
const pin = { id, package_id: id, grant_revision: integer, sha256: str };
const withAccess = (fields: Record<string, JsonSchema>) => obj({ ...fields, can_write: bool }, Object.keys(fields));
const binding = { tool: str, version: str, environment: str };
const target = { kind: str, base_id: nullable(id), input_version_ids: array(id) };
const program = all({ id, project_id: id, status: str, stage: str, event_cursor: str, error_code: nullable(str),
  result: nullable(all({ version_id: id, artifact_id: id })) });
const path = '/projects/:projectId/plugins/:id/frontend';
export const frontendContracts: ContractMap = {
  ['GET ' + path]: {
    summary: 'Load the approved offline Worker resource and currently authorized project bindings',
    response: { 200: withAccess({ ...pin, slug: str, version: str, source: str, inputs: array(str), outputs: array(str),
      tools: array(all(binding)) }) },
  },
  ['GET ' + path + '/status']: {
    summary: 'Check mount identity and revocation. Request access=1 to include current project write access.',
    querystring: obj({ access: choice('1') }), response: { 200: withAccess(pin) },
  },
  ['POST ' + path + '/invoke']: {
    summary: 'Invoke a user-approved bridge operation. Save and run require an Idempotency-Key.',
    headers: obj({ 'idempotency-key': str }),
    body: all({ ...pin, request: { oneOf: [
      all({ op: choice('read'), version_id: id }), all({ op: choice('save'), ...target, text: str }),
      all({ op: choice('run'), ...target, ...binding }), all({ op: choice('task', 'cancel'), run_id: id }),
    ] } }),
    response: { 200: { anyOf: [all({ version: versionSchema, text: str }), all({ version: versionSchema }), all({ run: runSchema }), all({ run: program })] } },
  },
};
