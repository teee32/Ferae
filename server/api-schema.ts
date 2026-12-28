/** Public JSON schema vocabulary. Documentation never contains internal paths or credential plaintext. */
export type JsonSchema = Record<string, unknown>;
export type Operation = { summary?: string; description?: string; headers?: JsonSchema; body?: JsonSchema; querystring?: JsonSchema; response?: Record<string | number, JsonSchema>; consumes?: string[]; produces?: string[]; security?: unknown[] };
export type ContractMap = Record<string, Operation>;
export const str: JsonSchema = { type: 'string' };
export const id: JsonSchema = { type: 'string', format: 'uuid' };
export const integer: JsonSchema = { type: 'integer' };
export const bool: JsonSchema = { type: 'boolean' };
export const timestamp: JsonSchema = { type: 'string', format: 'date-time' };
export const obj = (properties: Record<string, JsonSchema> = {}, required: string[] = []): JsonSchema => ({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: true });
export const array = (items: JsonSchema): JsonSchema => ({ type: 'array', items });
export const nullable = (value: JsonSchema): JsonSchema => ({ ...value, nullable: true });
export const choice = (...values: string[]): JsonSchema => ({ type: 'string', enum: values });
export const list = (item: JsonSchema): JsonSchema => obj({ items: array(item), total: integer }, ['items']);
export const ok = obj({ ok: bool }, ['ok']);
export const error = obj({ error: obj({ code: str, message: str }, ['code','message']) }, ['error']);
export const version = { ...integer, minimum: 1 };
export const locator = obj({ type: choice('pdf','epub','markdown','tex'), revision_id: id, source_revision_id: id, source_block_id: id, page: integer, rects: array(array({ type: 'number' })), href: str, cfi: str, path: str, start: integer, end: integer, start_line: integer, end_line: integer, quote: str });
export const selectionInput = obj({ quote: str, locator, prefix: str, suffix: str }, ['quote','locator']);
export const resolvedSelection = obj({ ...selectionInput.properties as Record<string, JsonSchema>, revision_id: id, source_fingerprint: str, spans: array(obj({source_block_id:id,start:integer,end:integer},['source_block_id','start','end'])), context: array(obj()) }, ['quote','locator','revision_id','source_fingerprint','spans','context']);
export const readingActionResult = obj({ analysis_id:id, action_kind:choice('dictionary','translation','sentence_analysis','passage_explanation','reading_brief'), action_version:integer, model:str, provider_revision_id:id, selection:resolvedSelection, data:obj(), evidence:array(obj()), generated:bool }, ['action_kind','action_version','model','selection','data','evidence']);
export const noteAttachment = obj({ document_id:id,revision_id:id,quote:str,locator,analysis_snapshot:nullable(readingActionResult),unavailable:bool,stale:bool });
export const user = obj({ id, workspace_id: id, name: str, role: choice('owner','admin','member','viewer') }, ['id','workspace_id','name','role']);
export const project = obj({ id, workspace_id: id, owner_id: id, parent_id: nullable(id), title: str, goal: str, status: choice('active','archived'), visibility: choice('private','workspace'), version, can_write: bool, can_manage: bool, created_at: timestamp, updated_at: timestamp }, ['id','owner_id','title','goal','status','visibility','version']);
export const document = obj({ id, owner_id: id, title: str, format: choice('pdf','epub','markdown','latex','office','csv'), status: choice('active','archived'), current_revision_id: nullable(id), revision_id: id, version, filename: str, mime: str, byte_size: {type:'string',pattern:'^[0-9]+$'}, parse_status: str, can_write: bool, created_at: timestamp, updated_at: timestamp }, ['id','owner_id','title','format','status','version']);
export const annotation = obj({ id, user_id: id, document_id: id, revision_id: id, kind: choice('bookmark','highlight','note'), quote: str, note: str, color: str, locator, analysis_snapshot:nullable(readingActionResult), stale: bool, version, deleted_at: nullable(timestamp), created_at: timestamp, updated_at: timestamp }, ['id','document_id','revision_id','kind','locator','version']);
export const position = obj({ user_id: id, document_id: id, revision_id: id, locator, progress: { type:'number', minimum:0, maximum:1 }, version, updated_at: timestamp }, ['document_id','revision_id','locator','progress','version']);
export const cipher = obj({ version: { type:'integer', enum:[1] }, iv: str, ciphertext: str }, ['version','iv','ciphertext']);
export const envelope = obj({ ...cipher.properties as Record<string,JsonSchema>, id: str, user_id: id, kind: choice('password','recovery','passkey','member'), salt: str, credential_id: str, parameters: obj() }, ['id','kind','iv','ciphertext']);
export const vault = obj({ id, workspace_id: id, owner_id: id, name: str, scope: choice('personal','workspace'), version, role: str, can_manage: bool, can_decrypt: bool, envelopes: array(envelope) }, ['id','name','scope','owner_id']);
export const providerInput = obj({ vault_id: id, name: str, scope: choice('personal','workspace'), protocol: choice('openai','openai-responses','anthropic','ollama'), base_url: { type:'string',format:'uri' }, model: str, purpose: choice('chat','embedding'), secret: cipher }, ['vault_id','name','scope','protocol','base_url','model','purpose','secret']);
export const provider = obj({ ...providerInput.properties as Record<string,JsonSchema>, id, revision_id: id, owner_id: id, can_manage: bool, can_decrypt: bool }, ['id','revision_id','vault_id','name','scope','protocol','base_url','model','purpose']);
export const grant = obj({ id, provider_id: id, revision_id: id, created_by: id, name: str, scope: choice('personal','workspace'), job_scoped: bool, mode: choice('temporary','full'), expires_at: nullable(timestamp), job_id: nullable(id), revoked_at: nullable(timestamp), created_at: timestamp, active: bool, can_revoke: bool }, ['id','provider_id','revision_id','mode','expires_at']);
const requestKinds = [
  'parse', 'compile', 'embed', 'thought_tree', 'summary', 'translation', 'concepts', 'vibe',
  'suggestions', 'dictionary', 'sentence_analysis', 'passage_explanation', 'reading_brief',
  'reading_path', 'index_enrichment', 'research_task',
];
export const jobInput = obj({ kind: choice(...requestKinds), document_id: id, revision_id: id, project_id: id, provider_id: id, embedding_provider_id: id, payload: obj({
  plugins:array(obj({installation_id:id,tools:array(obj({server:str,name:str},['server','name'])),confirmed_origins:array(str),skills:array(obj({name:str,activate:bool,arguments:array(str)},['name']))},['installation_id'])),
  expected_provider_revision_id: { ...id, description: 'research_task only. Reject the request if the resolved chat provider revision has changed.' },
  knowledge: { ...array({ ...obj({
    entry_id: id, version: { ...integer, minimum: 1, maximum: 2147483647 },
    content_hash: { ...str, pattern: '^[a-f0-9]{64}$' },
  }, ['entry_id','version','content_hash']), additionalProperties: false }), minItems: 1, maxItems: 4,
  description: 'research_task only. Distinct current approved entries from project_id. Sends up to 16 KiB of titles and content to the selected model. Cannot combine with plugins.' },
  edit_mode: choice('review','apply'), question: str, budget: obj({model_calls:integer,tool_calls:integer,input_tokens:integer,output_tokens:integer,wall_seconds:integer,egress_bytes:integer})
}) }, ['kind']);
// A diagram may run entirely without a document or a provider. The queue
// returns the stored row, including null bindings and an unpublished result.
export const job = obj({
  ...jobInput.properties as Record<string,JsonSchema>,
  kind: choice(...requestKinds, 'external_run', 'workflow'),
  document_id: nullable(id), revision_id: nullable(id), project_id: nullable(id),
  provider_id: nullable(id), embedding_provider_id: nullable(id),
  event_cursor: str, id, parent_workflow_id: nullable(id), user_id: id, workspace_id: id,
  provider_revision_id: nullable(id), embedding_revision_id: nullable(id),
  status: choice('queued','waiting_authorization','running','succeeded','failed','cancelled'),
  attempts: integer, checkpoint: obj(), progress: obj({ stage: str }),
  queue: choice('batch','interactive','external'),
  result: nullable(obj({ edit: obj({ proposal_id: id, revision_id: id, job_id: id }, ['proposal_id']) })),
  error: nullable(str), error_code: nullable(str), created_at: timestamp, updated_at: timestamp,
}, ['id','kind','status','attempts']);
export const block = obj({ id, source_block_id: id, document_id: id, revision_id: id, ordinal: integer, text: str, title: str, heading: str, locator, content_hash: str, score: { type:'number' }, source: choice('document','annotation') }, ['id','document_id','revision_id','text','locator']);
export const projectNoteHit = obj({ source: choice('project_note'), id, project_id: id, title: str, text: str, score: { type: 'number' } }, ['source','id','project_id','title','text','score']);
export const searchResult: JsonSchema = { anyOf: [block, projectNoteHit] };
export const citation = obj({ id: str, source_block_id: id, document_id: id, revision_id: id, quote: str, text: str, title: str, locator }, ['source_block_id','document_id','revision_id','locator']);
export const conversation = obj({ id, question: str, answer: str, citations: array(citation), project_id: nullable(id), usage: obj({ input_tokens: nullable(integer), output_tokens: nullable(integer) }), created_at: timestamp }, ['id','answer','citations']);
const dependencies = array(obj({name:str,required:bool},['name','required']));
export const domain = obj({schema_version:integer,api_versions:array(integer),inputs:array(str),outputs:array(str),tools:dependencies,capabilities:dependencies,frontend:str},
  ['schema_version','api_versions','inputs','outputs','tools','capabilities']);
export const schemas = { DomainManifest:domain, User:user, Project:project, Document:document, Annotation:annotation, ReadingPosition:position, SourceLocator:locator, SourceBlock:block, Citation:citation, Conversation:conversation, Vault:vault, Provider:provider, ExecutionGrant:grant, Job:job, ApiError:error };
