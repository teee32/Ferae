import { z } from 'zod';
import { memoryRequest } from '../memory/schema.js';
import { array, bool, choice, citation, id, integer, nullable, obj, str, timestamp, type ContractMap } from '../api-schema.js';

const memory = z.toJSONSchema(memoryRequest, {target:'openapi-3.0'});
const settings = {
  provider_id: nullable(id), embedding_provider_id: nullable(id), document_ids: array(id), retrieval_mode: choice('fulltext','hybrid'),
  auto_compact: bool, compact_threshold: { ...integer, minimum: 1, maximum: 99 },
};
const thread = obj({ id, project_id: id, title: str, version: integer, draft: str, draft_version: integer, ...settings, created_at: timestamp, updated_at: timestamp }, ['id','project_id','title','version','draft','draft_version','provider_id','embedding_provider_id','document_ids','retrieval_mode','auto_compact','compact_threshold','created_at','updated_at']);
const message = obj({ id, thread_id: id, sequence: integer, role: choice('user','assistant'), kind: choice('message','compaction'), status: choice('running','succeeded','failed','cancelled','interrupted'), content: str, citations: array(citation), usage: nullable(obj({ input_tokens: nullable(integer), output_tokens: nullable(integer) })), request_key: nullable(str), provider_id: nullable(id), provider_revision_id: nullable(id), error: nullable(str), error_code: nullable(str), stale: bool, unavailable: bool, created_at: timestamp, updated_at: timestamp }, ['id','thread_id','sequence','role','kind','status','content','citations','usage','request_key','error','error_code','created_at']);
const capabilities = obj({ provider_id: id, revision_id: id, model: str, context_window: nullable(integer), max_output_tokens: nullable(integer), vision: nullable(bool), tools: nullable(bool), source: choice('unknown','manual','provider') }, ['provider_id','revision_id','model','context_window','max_output_tokens','vision','tools','source']);
const capabilityInput = obj({ revision_id: id, context_window: nullable({ ...integer, minimum: 1024, maximum: 10000000 }), max_output_tokens: nullable({ ...integer, minimum: 1, maximum: 1000000 }), vision: nullable(bool), tools: nullable(bool) });
const context = obj({ provider_id: nullable(id), revision_id: nullable(id), model: nullable(str), context_window: nullable(integer), max_output_tokens: nullable(integer), vision: nullable(bool), tools: nullable(bool), source: choice('unknown','manual','provider'), estimated_tokens: integer, percent: nullable({ type: 'number' }), auto_compact: bool, compact_threshold: integer, estimate_includes: str, estimate_complete: bool, warning: nullable(str) }, ['provider_id','model','context_window','max_output_tokens','vision','tools','source','estimated_tokens','percent','auto_compact','compact_threshold']);
const checkpoint = obj({ id, through_sequence: integer, summary: str, created_at: timestamp }, ['id','through_sequence','summary','created_at']);
const idempotency = obj({ 'idempotency-key': { ...str, minLength: 1, maxLength: 200 } }, ['idempotency-key']);

export const threadContracts: ContractMap = {
  'GET /threads': { summary: 'List personal research threads in an authorized project', querystring: obj({ project_id: id }, ['project_id']), response: { 200: obj({ items: array(thread) }, ['items']) } },
  'POST /threads': { summary: 'Create a persistent personal project conversation', body: obj({ project_id: id, title: str }, ['project_id']), response: { 201: thread } },
  'GET /threads/:id': { summary: 'Read messages, draft and context state; revoked sources are redacted', querystring: obj({ before_sequence: integer, limit: integer }), response: { 200: obj({ thread, messages: array(message), checkpoints: array(checkpoint), context, has_more: bool }, ['thread','messages','checkpoints','context','has_more']) } },
  'PATCH /threads/:id': { summary: 'Update thread defaults with optimistic concurrency', body: obj({ version: integer, title: str, ...settings }, ['version']), response: { 200: thread } },
  'PUT /threads/:id/draft': { summary: 'Save a private draft with its independent optimistic version', body: obj({ draft: str, draft_version: integer }, ['draft','draft_version']), response: { 200: thread } },
  'POST /threads/:id/messages': { summary: 'Persist and start one idempotent evidence-grounded turn; poll thread for completion', description: 'Disconnecting does not cancel the request. Reusing the same key replays its status without a second paid call. Interrupted requests are never automatically retried. Questions can include up to 12000 characters of explicit user context; retrieval uses the first 1000 characters.', headers: idempotency, body: obj({ memory, query_mode:choice('keywords','question'),question: { ...str, minLength: 1, maxLength: 12000 }, provider_id: id, embedding_provider_id: id, document_ids: array(id), retrieval_mode: choice('fulltext','hybrid') }, ['question']), response: { 202: message } },
  'POST /threads/:id/compact': { summary: 'Explicitly compact older history, preserving original messages and the latest two turns', headers: idempotency, body: obj({memory}), response: { 202: message } },
  'POST /threads/:id/messages/:messageId/cancel': { summary: 'Cancel an active turn and fence result publication', response: { 200: message } },
  'GET /providers/:id/capabilities': { summary: 'Read current endpoint/model revision capability metadata without a network request', response: { 200: capabilities } },
  'PUT /providers/:id/capabilities': { summary: 'Replace personal manual capability overrides; empty object clears overrides', body: capabilityInput, response: { 200: capabilities } },
  'POST /providers/:id/capabilities/refresh': { summary: 'Fetch bounded explicit model metadata using an existing authorized provider; never infer from model names', response: { 200: capabilities } },
};
