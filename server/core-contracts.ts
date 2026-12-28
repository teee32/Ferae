import { supportedFiles } from './uploads/formats.js';
import { executionContracts } from './execution/contracts.js';
import {
  type ContractMap, type JsonSchema, obj, array, list, nullable, choice,
  str, id, integer, bool, timestamp, user, project, document, annotation,
  position, locator, version, noteAttachment,
} from './api-schema.js';

const properties = (schema: JsonSchema) => schema.properties as Record<string, JsonSchema>;
const bounded = (maximum: number, minimum = 0): JsonSchema => ({ type: 'string', maxLength: maximum, minLength: minimum });
const base64url: JsonSchema = { type: 'string', pattern: '^[A-Za-z0-9_-]+$', description: 'Unpadded base64url encoding; do not convert this value to a UUID.' };
const action = (name: string) => obj({ [name]: bool }, [name]);
const decimalBytes: JsonSchema = { type: 'string', pattern: '^[0-9]+$', description: 'Byte count encoded as a decimal string, preserving PostgreSQL bigint precision.' };
const nonnegativeVersion = { ...integer, minimum: 0, description: 'Use 0 only when no reading position exists; later writes must send the last returned version.' };
const versionQuery = obj({ version }, ['version']);
const metadataFields = { authors: { ...array(bounded(200, 1)), maxItems: 50 }, year: nullable({ ...integer, minimum: 1, maximum: 9999 }), tags: { ...array(bounded(80, 1)), maxItems: 50 } };
const metadata = obj(metadataFields, ['authors', 'year', 'tags']);
const metadataFilters = { author: { ...str, description: 'Case-insensitive author substring.' }, tag: { ...str, description: 'One complete tag, matched case-insensitively.' }, year_from: { ...integer, minimum: 1, maximum: 9999 }, year_to: { ...integer, minimum: 1, maximum: 9999 }, format: choice('pdf','epub','markdown','latex','office','csv'), status: choice('active','archived') };
const emptyBody = obj();
const challengeId: JsonSchema = { ...base64url, description: 'Opaque five-minute, one-use challenge identifier. Verification also requires the challenge cookie set by the options response.' };
const csrfToken: JsonSchema = { ...str, description: 'Keep in memory. Authenticated nonbrowser writes without Origin must send this as X-CSRF-Token. Browser writes must originate from PUBLIC_ORIGIN or a configured trusted client origin.' };
const authResult = obj({ user, csrf_token: csrfToken }, ['user', 'csrf_token']);

// These nested shapes retain WebAuthn's standard camelCase wire format.
// Only the surrounding Ferae request/response envelope uses snake_case.
const transport = choice('ble', 'hybrid', 'internal', 'nfc', 'usb', 'smart-card');
const credentialDescriptor = obj({ id: base64url, type: choice('public-key'), transports: array(transport) }, ['id', 'type']);
const extensionResults = {
  ...obj({ appid: bool, credProps: obj({ rk: bool }), hmacCreateSecret: bool, prf: obj({ enabled: bool }) }),
  description: 'Public WebAuthn extension results. PRF output and decrypted vault material must remain on the client and must not be included.',
};
const registrationOptions = obj({
  rp: obj({ id: str, name: str }, ['id', 'name']),
  user: obj({ id: base64url, name: str, displayName: str }, ['id', 'name', 'displayName']),
  challenge: base64url,
  pubKeyCredParams: array(obj({ type: choice('public-key'), alg: integer }, ['type', 'alg'])),
  timeout: { ...integer, minimum: 0 },
  excludeCredentials: array(credentialDescriptor),
  authenticatorSelection: obj({
    authenticatorAttachment: choice('platform', 'cross-platform'),
    residentKey: choice('required'),
    requireResidentKey: bool,
    userVerification: choice('required'),
  }),
  attestation: choice('none'),
  attestationFormats: array(str),
  extensions: obj({ prf: obj(), credProps: bool }),
  hints: array(str),
}, ['rp', 'user', 'challenge', 'pubKeyCredParams']);
const authenticationOptions = obj({
  challenge: base64url,
  rpId: str,
  timeout: { ...integer, minimum: 0 },
  allowCredentials: array(credentialDescriptor),
  userVerification: choice('required'),
  extensions: obj(),
  hints: array(str),
}, ['challenge', 'rpId', 'userVerification']);
const registrationResponse = obj({
  id: base64url,
  rawId: base64url,
  type: choice('public-key'),
  authenticatorAttachment: choice('platform', 'cross-platform'),
  clientExtensionResults: extensionResults,
  response: obj({
    clientDataJSON: base64url,
    attestationObject: base64url,
    authenticatorData: base64url,
    transports: array(transport),
    publicKeyAlgorithm: integer,
    publicKey: base64url,
  }, ['clientDataJSON', 'attestationObject']),
}, ['id', 'rawId', 'type', 'clientExtensionResults', 'response']);
const authenticationResponse = obj({
  id: base64url,
  rawId: base64url,
  type: choice('public-key'),
  authenticatorAttachment: choice('platform', 'cross-platform'),
  clientExtensionResults: extensionResults,
  response: obj({
    clientDataJSON: base64url,
    authenticatorData: base64url,
    signature: base64url,
    userHandle: nullable(base64url),
  }, ['clientDataJSON', 'authenticatorData', 'signature']),
}, ['id', 'rawId', 'type', 'clientExtensionResults', 'response']);
const registrationVerification = obj({ challenge_id: challengeId, response: registrationResponse }, ['challenge_id', 'response']);
const authenticationVerification = obj({ challenge_id: challengeId, response: authenticationResponse }, ['challenge_id', 'response']);
const registrationStart = obj({ options: registrationOptions, challenge_id: challengeId }, ['options', 'challenge_id']);
const authenticationStart = obj({ options: authenticationOptions, challenge_id: challengeId }, ['options', 'challenge_id']);
const passkey = obj({
  id: base64url, credential_id: base64url, name: str,
  created_at: timestamp, last_used_at: nullable(timestamp),
  backed_up: bool, device_type: choice('singleDevice', 'multiDevice'),
}, ['id', 'credential_id', 'name', 'created_at', 'last_used_at', 'backed_up', 'device_type']);
const session = obj({
  id, user_agent: str, created_at: timestamp, last_seen_at: timestamp,
  expires_at: timestamp, current: bool,
}, ['id', 'user_agent', 'created_at', 'last_seen_at', 'expires_at', 'current']);
const member = obj({ ...properties(user), active: bool, created_at: timestamp }, ['id', 'workspace_id', 'name', 'role', 'active', 'created_at']);
const invitationRole = choice('admin', 'member', 'viewer');
const invitation = obj({
  id, role: invitationRole, created_by: id, created_at: timestamp,
  expires_at: timestamp, used_at: nullable(timestamp), revoked_at: nullable(timestamp),
}, ['id', 'role', 'created_by', 'created_at', 'expires_at', 'used_at', 'revoked_at']);
const recovery = obj({
  token: base64url, user_id: id, expires_at: timestamp,
  recovery_url: { type: 'string', format: 'uri', description: 'The one-use token is placed in the URL fragment, not its query string. Display privately and do not log it.' },
}, ['token', 'user_id', 'expires_at', 'recovery_url']);

const projectMember = obj({ user_id: id, name: str, role: choice('editor', 'viewer') }, ['user_id', 'name', 'role']);
const projectDto = obj({ ...properties(project), member_role: nullable(choice('editor', 'viewer')) }, [
  'id', 'workspace_id', 'owner_id', 'parent_id', 'title', 'goal', 'status', 'visibility',
  'version', 'created_at', 'updated_at', 'member_role', 'can_write', 'can_manage',
]);
const projectListDto = obj({ ...properties(projectDto), document_count: integer }, [...projectDto.required as string[], 'document_count']);
const note = obj({
  id, project_id: id, user_id: id, title: str, body: str, version, attachments:array(noteAttachment),
  created_at: timestamp, updated_at: timestamp,
}, ['id', 'project_id', 'user_id', 'title', 'body', 'version', 'created_at', 'updated_at']);
const noteListDto = obj({ ...properties(note), author_name: str }, [...note.required as string[], 'author_name']);
const documentDto = obj({
  ...properties(document), workspace_id: id, byte_size: decimalBytes, can_reparse: bool, metadata,
}, ['id', 'workspace_id', 'owner_id', 'title', 'format', 'status', 'current_revision_id', 'version', 'created_at', 'updated_at', 'can_write', 'can_reparse', 'metadata']);
const revision = obj({
  id, document_id: id, hash: { ...str, pattern: '^[0-9a-f]{64}$' },
  filename: str, mime: str, byte_size: decimalBytes,
  parse_status: str, error: nullable(str), created_at: timestamp,
}, ['id', 'document_id', 'hash', 'filename', 'mime', 'byte_size', 'parse_status', 'error', 'created_at']);
const documentDetail = obj({ ...properties(documentDto), revisions: array(revision) }, [...documentDto.required as string[], 'revisions']);
const documentListDto = obj({
  ...properties(documentDto), parse_status: nullable(str), error: nullable(str),
  filename: nullable(str), byte_size: nullable(decimalBytes), mime: nullable(str),
}, [...documentDto.required as string[], 'parse_status', 'error', 'filename', 'byte_size', 'mime']);
const parseReceipt = {
  ...nullable(id),
  description: 'The uploader’s own parse job when available. Null can mean another editor already queued this revision. Read the document for current parsing status.',
};
const documentUploadResult = obj({
  ...properties(documentDto), revision_id: id, job_id: parseReceipt, parse_status: choice('queued', 'failed'),
}, [...documentDto.required as string[], 'revision_id', 'job_id', 'parse_status']);
// Older revision endpoints may omit parse_status.
const revisionUploadResult = obj(properties(documentUploadResult), [...documentDto.required as string[], 'revision_id', 'job_id']);
const fileUpload = obj({
  file: { type: 'string', format: 'binary', description: 'CSV, PDF, EPUB, UTF-8 Markdown, TeX, LaTeX ZIP or Office file. Check system/capabilities for extensions and byte limits.' },
  project_id: id,
  title: bounded(200, 1),
  metadata: { ...str, description: 'Optional JSON string containing authors (string[]), year (integer or null), and tags (string[]).' },
}, ['file']);
const annotationInput = obj({
  revision_id: id, kind: choice('bookmark', 'highlight', 'note'),
  quote: bounded(100_000), note: bounded(100_000), color: bounded(32, 1), locator, analysis_id:id,
}, ['revision_id', 'locator']);
const annotationDto = obj(properties(annotation), [
  'id', 'user_id', 'document_id', 'revision_id', 'kind', 'quote', 'note', 'color',
  'locator', 'version', 'deleted_at', 'created_at', 'updated_at',
]);
const positionDto = obj(properties(position), ['user_id', 'document_id', 'revision_id', 'locator', 'progress', 'version', 'updated_at']);
const binary: JsonSchema = { type: 'string', format: 'binary' };

/** Documentation only; the implementation owns validation and authorization. */
export const coreContracts: ContractMap = {
  'GET /openapi.json': {
    summary: 'Read the OpenAPI document for this Ferae deployment',
    description: 'Requires a session. For offline code generation use the public docs/openapi.json from the matching release.',
    response: { 200: obj({ openapi: str, info: obj({ title: str, version: str }, ['title', 'version']),
      servers: array(obj({ url: str }, ['url'])), paths: obj(), components: obj(), security: array(obj()),
    }, ['openapi', 'info', 'paths', 'components']) },
  },
  ...executionContracts,
  'GET /admin/system': {
    summary: 'Read manager-only deployment diagnostics without secrets, file paths, or other workspaces’ job counts',
    description: 'TLS inspection uses normal certificate/hostname verification and a three-second deadline. An unreachable public origin behind NAT is reported as unavailable; no certificate or DNS changes are performed. Worker enabled reports this process configuration, not a remote worker heartbeat. Storage data_bytes is apparent application-directory usage; filesystem metrics describe the containing volume.',
    response: { 200: obj({
      version: str, release:nullable(obj({version:str,git_sha:nullable(str),dirty:nullable(bool),build_id:str,schema_version:str})), checked_at: timestamp, public_origin: { ...str, format:'uri' }, rp_id: str,
      database: obj({connected:bool,version:nullable(str)},['connected','version']),
      storage: obj({status:choice('ok','partial','unavailable'),data_bytes:nullable(integer),file_count:nullable(integer),filesystem_total_bytes:nullable(integer),filesystem_available_bytes:nullable(integer),error_code:str},['status','data_bytes','file_count','filesystem_total_bytes','filesystem_available_bytes']),
      worker: obj({enabled:bool},['enabled']),
      queue: obj({available:bool,total:integer,counts:obj({queued:integer,running:integer,waiting_authorization:integer,succeeded:integer,failed:integer,cancelled:integer},['queued','running','waiting_authorization','succeeded','failed','cancelled'])},['available','total','counts']),
      tls: obj({status:choice('verified','unavailable','not_https'),issuer:nullable(str),valid_from:nullable(timestamp),valid_to:nullable(timestamp),remaining_days:nullable(integer),reason:str},['status','issuer','valid_from','valid_to','remaining_days']),
      model_allowed_origins:array({ ...str, format:'uri' }),
    },['version','checked_at','public_origin','rp_id','database','storage','worker','queue','tls','model_allowed_origins']) },
  },
  'GET /system/status': {
    summary: 'Read public setup state and configured WebAuthn origin', security: [],
    response: { 200: obj({ initialized: bool, registration: choice('bootstrap', 'invitation'), public_origin: { ...str, format: 'uri' }, rp_id: str }, ['initialized', 'registration', 'public_origin', 'rp_id']) },
  },
  'GET /auth/me': {
    summary: 'Read the current account and in-memory CSRF token; anonymous clients receive null values', security: [],
    response: { 200: obj({ user: nullable(user), csrf_token: nullable(csrfToken) }, ['user', 'csrf_token']) },
  },
  'POST /auth/register/options': {
    summary: 'Begin bootstrap or invited registration; the invitation determines the account role', security: [],
    body: { ...obj({ name: bounded(80, 1), bootstrap_token: str, invitation_token: str }, ['name']), anyOf: [{ required: ['bootstrap_token'] }, { required: ['invitation_token'] }] },
    response: { 200: registrationStart },
  },
  'POST /auth/register/verify': {
    summary: 'Consume the registration challenge, verify user presence/verification, and create a session', security: [],
    body: registrationVerification, response: { 200: authResult },
  },
  'POST /auth/login/options': {
    summary: 'Begin discoverable Passkey login; user verification is required', security: [],
    body: emptyBody, response: { 200: authenticationStart },
  },
  'POST /auth/login/verify': {
    summary: 'Consume a browser-bound login challenge and create a session', security: [],
    body: authenticationVerification, response: { 200: authResult },
  },
  'POST /auth/recovery/options': {
    summary: 'Begin registration of a replacement Passkey using an expiring account-recovery token', security: [],
    body: obj({ recovery_token: bounded(100, 1) }, ['recovery_token']), response: { 200: registrationStart },
  },
  'POST /auth/recovery/verify': {
    summary: 'Complete one-use recovery; replace old Passkeys and revoke sessions/execution grants without decrypting vaults', security: [],
    body: registrationVerification, response: { 200: authResult },
  },
  'POST /auth/logout': {
    summary: 'Revoke the current session and clear its cookie', body: emptyBody,
    response: { 200: action('logged_out') },
  },
  'POST /auth/logout-all': {
    summary: 'Revoke every session belonging to the current user', body: emptyBody,
    response: { 200: action('logged_out') },
  },
  'GET /auth/sessions': {
    summary: 'List only the current user’s unexpired, unrevoked sessions', response: { 200: list(session) },
  },
  'DELETE /auth/sessions/:id': {
    summary: 'Revoke one of the current user’s sessions; never changes another user’s session', response: { 200: action('revoked') },
  },
  'GET /auth/passkeys': {
    summary: 'List public metadata for the current user’s Passkeys', response: { 200: list(passkey) },
  },
  'POST /auth/passkeys/options': {
    summary: 'Begin adding a discoverable Passkey to the signed-in account',
    body: obj({ name: bounded(80, 1) }), response: { 200: registrationStart },
  },
  'POST /auth/passkeys/verify': {
    summary: 'Verify an additional Passkey bound to the current account and session', body: registrationVerification,
    response: { 200: obj({ ...properties(authResult), credential_id: base64url }, ['user', 'csrf_token', 'credential_id']) },
  },
  'PATCH /auth/passkeys/:id': {
    summary: 'Rename a Passkey owned by the current user; id is a base64url credential ID',
    body: obj({ name: bounded(80, 1) }, ['name']), response: { 200: obj({ id: base64url, name: str }, ['id', 'name']) },
  },
  'DELETE /auth/passkeys/:id': {
    summary: 'Delete an owned Passkey; deleting the last credential returns LAST_PASSKEY', response: { 200: action('deleted') },
  },
  'POST /auth/unlock/options': {
    summary: 'Begin user verification for a specific owned Passkey without changing the login session',
    body: obj({ credential_id: base64url }, ['credential_id']), response: { 200: authenticationStart },
  },
  'POST /auth/unlock/verify': {
    summary: 'Verify account/session-bound vault unlock; PRF outputs must remain on the client',
    body: authenticationVerification, response: { 200: obj({ verified: bool, user_id: id, credential_id: base64url }, ['verified', 'user_id', 'credential_id']) },
  },
  'GET /invitations': {
    summary: 'List invitations in the current workspace; administrator permission required', response: { 200: list(invitation) },
  },
  'POST /invitations': {
    summary: 'Create a one-use invitation; only the workspace owner can invite administrators',
    body: obj({ role: invitationRole, expires_in_days: { ...integer, minimum: 1, maximum: 30, default: 7 } }),
    response: { 200: obj({ id, role: invitationRole, expires_at: timestamp, token: base64url }, ['id', 'role', 'expires_at', 'token']) },
  },
  'DELETE /invitations/:id': {
    summary: 'Revoke a workspace invitation before acceptance; administrator permission required', response: { 200: action('revoked') },
  },
  'GET /members': {
    summary: 'Read the authenticated workspace member directory without credentials or private content', response: { 200: list(member) },
  },
  'PATCH /members/:id': {
    summary: 'Change a non-owner member’s name, role or active state; role changes revoke sessions and deactivation also revokes grants',
    body: obj({ name: bounded(80, 1), role: invitationRole, active: bool }), response: { 200: member },
  },
  'POST /members/:id/recovery': {
    summary: 'Issue a new recovery token; only the workspace owner can recover administrator accounts',
    body: obj({ expires_in_minutes: { ...integer, minimum: 5, maximum: 60, default: 30 } }), response: { 200: recovery },
  },
  'GET /projects': {
    summary: 'List readable projects, including archived projects unless filtered; administrators do not bypass private visibility',
    querystring: obj({ status: choice('active', 'archived') }), response: { 200: list(projectListDto) },
  },
  'POST /projects': {
    summary: 'Create a private or workspace-readable project, optionally beneath a writable parent',
    body: obj({ title: bounded(200, 1), goal: bounded(20_000), parent_id: nullable(id), visibility: choice('private', 'workspace') }, ['title']),
    response: { 201: projectDto },
  },
  'GET /projects/:id': {
    summary: 'Read a project with effective write and membership-management capabilities', response: { 200: projectDto },
  },
  'PATCH /projects/:id': {
    summary: 'Update a project using optimistic version checking; sharing and parent changes require project management permission',
    body: obj({ title: bounded(200, 1), goal: bounded(20_000), status: choice('active', 'archived'), visibility: choice('private', 'workspace'), parent_id: nullable(id), version }, ['version']),
    response: { 200: projectDto },
  },
  'DELETE /projects/:id': {
    summary: 'Delete a managed project and its notes and references, keeping original documents. Resolve child projects and research threads first. Active jobs, external runs (including pending stops) and agent tasks return 409 PROJECT_HAS_ACTIVE_JOBS, PROJECT_HAS_ACTIVE_RUNS and PROJECT_HAS_AGENT_TASKS respectively.',
    response: { 200: action('deleted') },
  },
  'GET /projects/:id/members': {
    summary: 'List explicitly assigned project collaborators; the owner and workspace visibility are represented on the project',
    response: { 200: list(projectMember) },
  },
  'POST /projects/:id/members': {
    summary: 'Add or update a workspace collaborator; only project managers may change membership',
    body: obj({ user_id: id, role: choice('editor', 'viewer') }, ['user_id', 'role']),
    response: { 200: obj({ project_id: id, user_id: id, role: choice('editor', 'viewer') }, ['project_id', 'user_id', 'role']) },
  },
  'DELETE /projects/:id/members/:userId': {
    summary: 'Remove explicit project membership; workspace-visible projects remain readable to workspace members',
    response: { 200: action('deleted') },
  },
  'GET /projects/:id/notes': {
    summary: 'List shared project notes with author display names', response: { 200: list(noteListDto) },
  },
  'POST /projects/:id/notes': {
    summary: 'Create a shared note in a writable project',
    headers:obj({'idempotency-key':bounded(200,1)}),body: obj({ title: bounded(200, 1), body: bounded(500_000), analysis_id:id, annotation_id:id }, ['title']), response: { 201: note },
  },
  'PATCH /projects/:id/notes/:noteId': {
    summary: 'Edit a shared note only when the supplied version still matches',
    body: obj({ title: bounded(200, 1), body: bounded(500_000), version }, ['version']), response: { 200: note },
  },
  'DELETE /projects/:id/notes/:noteId': {
    summary: 'Delete a shared note using the last observed version', querystring: versionQuery, response: { 200: action('deleted') },
  },
  'GET /documents': {
    summary: 'List readable document metadata, with descendant-project scope, archive opt-in and pagination',
    querystring: obj({ project_id: id, include_archived: { ...bool, default: false }, q: str, ...metadataFilters, limit: { ...integer, minimum: 1, maximum: 200, default: 100 }, offset: { ...integer, minimum: 0, default: 0 } }),
    response: { 200: obj({ items: array(documentListDto), total: integer }, ['items', 'total']) },
  },
  'POST /documents': {
    summary: 'Stream a new document to persistent storage and queue parsing; optional project attachment requires write access',
    consumes: ['multipart/form-data'], body: fileUpload, querystring: obj({ project_id: id }), response: { 201: documentUploadResult },
  },
  'GET /documents/:id': {
    summary: 'Read a document and revision metadata without exposing internal storage paths', response: { 200: documentDetail },
  },
  'PATCH /documents/:id': {
    summary: 'Owner-only metadata, rename or archive update with optimistic version checking',
    body: obj({ title: bounded(200, 1), status: choice('active', 'archived'), metadata: { ...obj(metadataFields), description: 'Partial update: omitted fields remain unchanged; arrays replace the previous array; year:null clears the year.' }, version }, ['version']), response: { 200: documentDto },
  },
  'DELETE /documents/:id': {
    summary: 'Owner-only global deletion of the document, revisions, private reading state and derived references', response: { 200: action('deleted') },
  },
  'POST /documents/:id/revisions': {
    summary: 'Upload a new revision of the same format with a check for concurrent changes',
    description: 'Write access is checked again at publication. If the head changed during transfer, HTTP 409 REVISION_CONFLICT leaves it intact. Older locators keep pointing at their original files.',
    consumes: ['multipart/form-data'], body: obj({ file: properties(fileUpload).file! }, ['file']), response: { 201: revisionUploadResult },
  },
  'PUT /projects/:id/documents/:documentId': {
    summary: 'Reference an owned document in a writable project without reparsing or copying its source',
    body: emptyBody, response: { 200: obj({ project_id: id, document_id: id }, ['project_id', 'document_id']) },
  },
  'DELETE /projects/:id/documents/:documentId': {
    summary: 'Remove only this project’s reference; preserve the document and other project references', response: { 200: action('removed') },
  },
  'GET /documents/:id/file': {
    summary: 'Read an authenticated original file or revision with byte Range, If-Range, ETag and conditional GET support',
    querystring: obj({ revision_id: id }),
    headers: obj({ Range: { ...str, example: 'bytes=0-1023' }, 'If-Range': { ...str, description: 'The previously returned ETag. A mismatch returns the full file.' }, 'If-None-Match': str }),
    produces: [...new Set(supportedFiles.map(file => file.mime))],
    response: { 200: binary, 206: binary, 304: { description: 'Not modified; no response body.' }, 416: { description: 'Unsatisfiable range; Content-Range contains the full byte length and the body is empty.' } },
  },
  'HEAD /documents/:id/file': {
    summary: 'Read authenticated file metadata and Range response headers without transferring bytes',
    querystring: obj({ revision_id: id }),
    headers: obj({ Range: str, 'If-Range': str, 'If-None-Match': str }),
    response: { 200: { description: 'File headers; no body.' }, 206: { description: 'Partial-content headers; no body.' }, 304: { description: 'Not modified; no body.' }, 416: { description: 'Unsatisfiable range; no body.' } },
  },
  'GET /documents/:id/position': {
    summary: 'Read only the current user’s saved position; null when no position has been saved', response: { 200: nullable(positionDto) },
  },
  'PUT /documents/:id/position': {
    summary: 'Save the actual current position, including backwards movement; stale versions return VERSION_CONFLICT',
    body: obj({ revision_id: id, locator, progress: { type: 'number', minimum: 0, maximum: 1 }, version: nonnegativeVersion }, ['revision_id', 'locator', 'progress', 'version']),
    response: { 200: positionDto },
  },
  'GET /documents/:id/annotations': {
    summary: 'List only the current user’s annotations; optionally include deletion tombstones or a specific revision',
    querystring: obj({ include_deleted: { ...bool, default: false }, revision_id: id }), response: { 200: list(annotationDto) },
  },
  'POST /documents/:id/annotations': {
    summary: 'Create a private annotation, note or bookmark on an accessible revision, including for read-only members',
    headers:obj({'idempotency-key':bounded(200,1)}),body: annotationInput, response: { 201: annotationDto },
  },
  'PATCH /annotations/:id': {
    summary: 'Update an owned, undeleted annotation with version checking; document/revision identity cannot be changed',
    body: obj({ kind: choice('bookmark', 'highlight', 'note'), quote: bounded(100_000), note: bounded(100_000), color: bounded(32, 1), locator, version }, ['version']),
    response: { 200: annotationDto },
  },
  'DELETE /annotations/:id': {
    summary: 'Create a private annotation deletion tombstone; stale updates cannot resurrect it',
    querystring: versionQuery, response: { 200: obj({ deleted: bool, version }, ['deleted', 'version']) },
  },
};
