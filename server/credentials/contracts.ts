import {
  array, bool, choice, cipher, envelope, grant, id, integer, list, nullable, obj, ok,
  provider, providerInput, str, timestamp, vault, version,
  type ContractMap, type JsonSchema,
} from '../api-schema.js';

const bounded = (minimum: number, maximum: number): JsonSchema => ({ type: 'string', minLength: minimum, maxLength: maximum });
const purpose = choice('chat', 'embedding');
const scope = choice('personal', 'workspace');
const envelopeList = { ...array(envelope), minItems: 1, maxItems: 30 };
const publicJwk = {
  ...obj({ kty: choice('EC'), crv: choice('P-256'), x: bounded(40, 50), y: bounded(40, 50) }, ['kty', 'crv', 'x', 'y']),
  description: 'Separate P-256 ECDH public key, not a WebAuthn credential key. Private JWK parameter d is forbidden.',
};
const identity = obj({ user_id: id, vault_id: id, public_jwk: publicJwk, encrypted_private: cipher, fingerprint: str, version, updated_at: timestamp },
  ['user_id', 'vault_id', 'public_jwk', 'encrypted_private', 'fingerprint', 'version']);
const publicIdentity = obj({ user_id: id, public_jwk: publicJwk, fingerprint: str, version }, ['user_id', 'public_jwk', 'fingerprint', 'version']);
const member = obj({ user_id: id, name: str, role: choice('owner', 'manager', 'decrypt'), fingerprint: nullable(str) }, ['user_id', 'name', 'role']);
const defaultInput = obj({ purpose, provider_id: id, scope: choice('personal', 'workspace', 'project', 'personal_project'), project_id: id }, ['purpose', 'provider_id', 'scope']);
const defaultBinding = obj({ ...defaultInput.properties as Record<string, JsonSchema>, scope_key: str, workspace_id: id, user_id: nullable(id), project_id: nullable(id), updated_at: timestamp },
  ['scope_key', 'scope', 'workspace_id', 'user_id', 'project_id', 'purpose', 'provider_id', 'updated_at']);
const usage = obj({ input_tokens: nullable(integer), output_tokens: nullable(integer) }, ['input_tokens', 'output_tokens']);
const usageRecord = obj({
  id, user_id: id, provider_id: id, provider_name: str, revision_id: id, grant_id: nullable(id), model: str,
  project_id: nullable(id), job_id: nullable(id), purpose, input_tokens: nullable(integer), output_tokens: nullable(integer),
  latency_ms: integer, status: choice('success', 'failed'), created_at: timestamp,
}, ['id', 'user_id', 'provider_id', 'revision_id', 'model', 'purpose', 'input_tokens', 'output_tokens', 'latency_ms', 'status', 'created_at']);

/** Credential schemas document ciphertext and explicit authorization without exposing stored execution keys. */
export const credentialContracts: ContractMap = {
  'GET /vaults': {
    summary: 'List personal and shared vaults for which the signed-in user has decryption permission',
    response: { 200: list(vault) },
  },
  'POST /vaults': {
    summary: 'Create a vault with client-encrypted key envelopes; workspace scope requires a workspace manager',
    body: obj({ name: bounded(1, 120), scope, envelopes: envelopeList }, ['name', 'scope', 'envelopes']),
    response: { 201: vault },
  },
  'GET /vaults/:id': {
    summary: 'Read vault metadata and only the current user’s encrypted key envelopes',
    response: { 200: vault },
  },
  'GET /vaults/:id/envelopes': {
    summary: 'Read only the current user’s encrypted unlock envelopes',
    response: { 200: list(envelope) },
  },
  'PUT /vaults/:id/envelopes': {
    summary: 'Replace the current user’s complete envelope set with optimistic concurrency, without modifying other members',
    body: obj({ envelopes: envelopeList, version }, ['envelopes', 'version']),
    response: { 200: ok },
  },
  'GET /vaults/:id/members': {
    summary: 'List vault owner and members with explicit decryption or management permission',
    response: { 200: list(member) },
  },
  'POST /vaults/:id/members': {
    summary: 'Share a workspace vault using a member envelope bound to the member’s current public-key fingerprint. Re-read the vault version after sharing or changing a role. Downgrading a manager to decrypt revokes their model and plugin execution grants in this vault.',
    body: obj({ user_id: id, role: choice('manager', 'decrypt'), envelope: { ...envelope, description: 'kind must be member; parameters contain recipient_fingerprint and authenticated sender_user_id.' } }, ['user_id', 'role', 'envelope']),
    response: { 200: ok },
  },
  'DELETE /vaults/:id/members/:userId': {
    summary: 'Remove future vault access, encrypted envelopes and execution grants created by the removed member. Removing a current member advances the vault version.',
    response: { 200: obj({ ok: bool, rotation_recommended: bool }, ['ok', 'rotation_recommended']) },
  },
  'GET /encryption-identity': {
    summary: 'Read the current user’s public key and client-encrypted private encryption identity',
    response: { 200: identity },
  },
  'PUT /encryption-identity': {
    summary: 'Publish an encryption identity; replacing an existing identity requires its current version and explicit rotation consent',
    body: obj({ vault_id: id, public_jwk: publicJwk, encrypted_private: cipher, version, rotate: bool }, ['vault_id', 'public_jwk', 'encrypted_private']),
    response: { 200: identity },
  },
  'GET /members/:id/encryption-identity': {
    summary: 'Read a workspace member’s public encryption identity for fingerprint verification',
    response: { 200: publicIdentity },
  },
  'GET /providers': {
    summary: 'List personal and workspace provider metadata without encrypted or plaintext keys',
    response: { 200: list(provider) },
  },
  'GET /providers/:id': {
    summary: 'Read provider metadata; encrypted secret is included only when the user has vault decryption permission',
    querystring: obj({ revision_id: { ...id, description: 'Optional immutable historical configuration revision; defaults to the current revision.' } }),
    response: { 200: provider },
  },
  'POST /providers': {
    summary: 'Create a named model connection with a client-encrypted secret; this does not authorize server execution',
    body: providerInput,
    response: { 201: provider },
  },
  'PATCH /providers/:id': {
    summary: 'Create an immutable provider revision using optimistic concurrency; vault and sharing scope cannot change',
    body: obj({ ...providerInput.properties as Record<string, JsonSchema>, revision_id: id }, [
      ...providerInput.required as string[], 'revision_id',
    ]),
    response: { 200: provider },
  },
  'DELETE /providers/:id': {
    summary: 'Soft-delete the connection, clear default bindings and revoke all of its execution grants',
    response: { 200: ok },
  },
  'POST /providers/:id/grants': {
    summary: 'Explicitly authorize server use of a decrypted key: temporary in-memory access or persistent Full access until revocation',
    body: obj({
      mode: choice('temporary', 'full'), api_key: { ...bounded(0, 16384), writeOnly: true, description: 'Plaintext accepted only by this explicit grant endpoint. Never included in responses or logs.' },
      expires_at: { ...timestamp, description: 'Temporary mode only; defaults to one hour if omitted. Full access rejects this field.' },
      job_id: { ...id, description: 'Temporary mode only; restrict use to this job owned by the current user.' },
      revision_id: { ...id, description: 'Bind authorization to this immutable revision. When job_id is supplied it must match the job’s bound provider revision.' },
    }, ['mode', 'api_key']),
    response: { 201: grant },
  },
  'GET /grants': {
    summary: 'Page through visible grants and revocation permissions without returning any key material',
    description: '按创建时间和 ID 降序返回。下一页沿用相同筛选和原始游标。只有授权者可读绑定的任务 ID。',
    querystring: obj({
      provider_id: { ...id, description: '限定到一个可见模型配置，包含其历史修订。' },
      revision_id: { ...id, description: '限定到一个不可变的模型配置修订。' },
      limit: { ...integer, minimum: 1, maximum: 500, default: 500, description: '每页条数，默认返回最近 500 条。' },
      cursor: { ...bounded(64,64), description: '传上页的 next_cursor。首次请求省略，不要自行拼接时间。' },
    }),
    response: { 200: obj({ items: array(grant), total: integer,
      next_cursor: { ...nullable(str), description: '下一页游标。为空时已经读完当前可见记录。' },
    }, ['items', 'next_cursor']) },
  },
  'DELETE /grants/:id': {
    summary: 'Revoke future server use and erase the stored execution copy',
    response: { 200: ok },
  },
  'GET /provider-defaults': {
    summary: 'List personal and authorized shared default model bindings',
    response: { 200: list(defaultBinding) },
  },
  'PUT /provider-defaults': {
    summary: 'Set a model default for personal, personal-project, project or workspace scope; running jobs keep their bound revision',
    body: defaultInput,
    response: { 200: defaultBinding },
  },
  'POST /providers/:id/test': {
    summary: 'Run a real capability test on the server using an existing execution grant; rejects private or expired credentials',
    body: obj(),
    response: { 200: obj({ reachable: bool, authenticated: bool, capability: bool, message: str, usage, dimensions: integer }, ['reachable', 'authenticated', 'capability', 'message']) },
  },
  'GET /providers/:id/models': {
    summary: 'Discover model IDs using a valid server execution grant',
    response: { 200: list(str) },
  },
  'GET /usage': {
    summary: 'Read up to 200 of the current user’s server model calls; unknown usage remains null',
    response: { 200: list(usageRecord) },
  },
};
