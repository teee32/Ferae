import { array, bool, error, id, integer, list, nullable, obj, str, timestamp, type ContractMap } from '../api-schema.js';
import { artifactEditContracts } from '../edits/artifacts.js';
import { uploadContracts } from '../uploads/contracts.js';

const target = {
  project_id: id,
  kind: str,
  artifact_id: nullable(id),
  expected_version_id: nullable(id),
  input_version_ids: array(id),
};
const content = { byte_size: integer, sha256: str };
const uploadContent = { byte_size: { ...integer, minimum: 0 }, sha256: { ...str, pattern: '^[a-f0-9]{64}$' } };
const bytes = { content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } };
const tool = { tool: str, version: str, environment: str };
const input = obj({ ...target, ...tool }, ['project_id', 'kind', 'input_version_ids', ...Object.keys(tool)]);
const headers = obj({ 'idempotency-key': { ...str, minLength: 1, maxLength: 200 } }, ['idempotency-key']);
const versionFields = {
  id,
  artifact_id: id,
  project_id: id,
  author_id: id,
  kind: str,
  parent_id: nullable(id),
  input_version_ids: array(id),
  run_id: nullable(id),
  ...content,
  created_at: timestamp,
  sealed_at: nullable(timestamp),
  received_chunks: array(integer),
  chunk_bytes: integer,
};
const version = obj(versionFields, Object.keys(versionFields));
const runFields = {
  id,
  project_id: id,
  event_cursor: str,
  status: str,
  stage: str,
  input,
  created_at: timestamp,
  updated_at: timestamp,
  error_code: nullable(str),
  result: nullable(obj({ artifact_id: id, version_id: id }, ['artifact_id', 'version_id'])),
  dispatch_checks: integer,
  submit_reservations: nullable(integer),
  queue_ms: nullable(integer),
  execution_ms: nullable(integer),
  publication_ms: nullable(integer),
  output_bytes: nullable(integer),
  tool_calls: nullable(integer),
  model_tokens: nullable(integer),
};
const run = obj(runFields, Object.keys(runFields));

export const workContracts: ContractMap = {
  ...artifactEditContracts,
  'POST /artifact-uploads': {
    summary: 'Start or resume a project version. Supply both artifact_id and expected_version_id to edit.',
    headers,
    body: obj({ ...target, ...uploadContent }, ['project_id', 'kind', 'byte_size', 'sha256']),
    response: { 201: version },
  },
  'GET /artifact-uploads/:id': {
    summary: 'Read your version upload and received chunk indices',
    response: { 200: version },
  },
  'PUT /artifact-uploads/:id/chunks/:index': {
    ...uploadContracts['PUT /uploads/:id/chunks/:index'],
    response: { 200: version, 415: error, 422: error, 503: error },
  },
  'POST /artifact-uploads/:id/complete': {
    summary: 'Verify all bytes and compare-and-swap the project artifact head',
    response: { 200: version, 422: error },
  },
  'DELETE /artifact-uploads/:id': {
    summary: 'Discard an unpublished user upload',
    response: { 200: obj({ ok: bool }, ['ok']) },
  },
  'GET /artifact-versions/:id': { summary: 'Read a sealed version and its provenance', response: { 200: version } },
  'HEAD /artifact-versions/:id/content': {
    summary: 'Check authorized artifact byte length, range and ETag without reading the body',
    headers: obj({ range: str, 'if-range': str }),
    response: { 200: { description: 'File headers' }, 206: { description: 'Range headers' },
      416: { description: 'Unsatisfiable range' } },
  },
  'GET /artifact-versions/:id/content': {
    summary: 'Download immutable bytes',
    headers: obj({ range: str, 'if-range': str }),
    response: {
      200: bytes,
      206: bytes,
      416: { type: 'null', description: 'Unsatisfiable range' },
    },
  },
  'GET /artifacts/:id': { summary: 'Read the current artifact head', response: { 200: version } },
  'GET /projects/:id/artifacts': {
    summary: 'Latest 200 project artifacts',
    response: {
      200: list(
        obj({ id, kind: str, head_id: id, ...content, sealed_at: timestamp }, [
          'id',
          'kind',
          'head_id',
          'sha256',
          'byte_size',
          'sealed_at',
        ]),
      ),
    },
  },
  'GET /run-tools': {
    querystring: obj({ project_id: id }),
    summary: 'Available versioned executor bindings',
    response: { 200: list(obj(tool, Object.keys(tool))) },
  },
  'POST /runs': {
    summary: 'Queue a project run against sealed inputs. Owner cancels via POST /jobs/{id}/cancel.',
    headers,
    body: obj({ ...target, ...tool, approval_id:id }, ['project_id', 'kind', 'input_version_ids', ...Object.keys(tool)]),
    response: { 202: run },
  },
  'GET /runs/:id': {
    summary: 'Project-visible run snapshot. Unknown external state does not imply failure.',
    response: { 200: run },
  },
  'GET /projects/:id/runs': {
    querystring: obj({ before: id }),
    summary: 'Up to 100 project runs before the given run ID, newest first',
    response: { 200: list(run) },
  },
  'GET /runs/:id/events': {
    summary: 'SSE run snapshots with cursor recovery and terminal replay',
    headers: obj({ 'last-event-id': str }),
    querystring: obj({ cursor: str }),
    response: { 200: { content: { 'text/event-stream': { schema: str } } }, 503: error },
  },
};

export { version as versionSchema, run as runSchema };
