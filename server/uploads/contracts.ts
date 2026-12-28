import { array, choice, id, integer, nullable, obj, str, timestamp, type ContractMap } from '../api-schema.js';

const result = obj({ id, revision_id: id, job_id: id, parse_status: str }, ['id','revision_id','job_id','parse_status']);
const session = obj({
  id, filename: str, byte_size: integer, sha256: str, chunk_bytes: integer, total_chunks: integer,
  received_chunks: array(integer), received_bytes: integer,
  status: choice('uploading','assembling','completed','failed','cancelled','expired'),
  project_id: nullable(id), document_id: nullable(id), import_item_id: nullable(id), created_at: timestamp, expires_at: timestamp,
  error: nullable(obj({ code: str, message: str }, ['code','message'])), result: nullable(result),
}, ['id','filename','byte_size','sha256','chunk_bytes','total_chunks','received_chunks','received_bytes','status','project_id','document_id','created_at','expires_at','error','result']);

export const uploadContracts: ContractMap = {
  'GET /uploads/capabilities': { summary: 'Read resumable upload limits', response: { 200: obj({ max_file_bytes: integer, chunk_bytes: integer, max_parallel_chunks: integer, max_active_uploads: integer, expires_after_hours: integer, legacy_max_file_bytes: integer }, ['max_file_bytes','chunk_bytes','max_parallel_chunks','max_active_uploads','expires_after_hours','legacy_max_file_bytes']) } },
  'POST /uploads': { summary: 'Create an owner-bound resumable upload', headers: obj({ 'idempotency-key': str }), body: obj({ filename: str, byte_size: { type: 'integer', minimum: 1, maximum: 2147483648 }, sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' }, project_id: id, document_id: id, import_item_id: id, title: str, metadata: obj() }, ['filename','byte_size','sha256']), response: { 201: session } },
  'GET /uploads': { summary: 'List your unfinished uploads', querystring: obj({ include_completed: { type: 'boolean' } }), response: { 200: obj({ items: array(session) }, ['items']) } },
  'GET /uploads/:id': { summary: 'Read upload progress and its idempotent result', response: { 200: session } },
  'PUT /uploads/:id/chunks/:index': { summary: 'Stream a fixed-size SHA-256 checked chunk', headers: obj({ 'x-chunk-sha256': { type: 'string', pattern: '^[a-f0-9]{64}$' } }, ['x-chunk-sha256']), consumes: ['application/octet-stream'], body: { type: 'string', format: 'binary' }, response: { 200: session } },
  'POST /uploads/:id/complete': { summary: 'Queue asynchronous assembly without duplicating a document', response: { 200: session, 202: session } },
  'DELETE /uploads/:id': { summary: 'Cancel an unfinished upload', response: { 200: session } },
};
