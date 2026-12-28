import { z } from 'zod';
import { array, choice, error, id, list, nullable, obj, ok, bool, str, timestamp, type ContractMap } from '../api-schema.js';
import { issueSchema, names, operations } from './schemas.js';

const schema = (s: z.ZodType) => z.toJSONSchema(s, { target: 'openapi-3.0', io: 'input' });
const base = '/projects/:id/external-clients';
const record = schema(issueSchema.required().extend({
  id: z.uuid(), project_id: z.uuid(), user_id: z.uuid(),
  created_at: z.iso.datetime(), revoked_at: z.iso.datetime().nullable(),
}));
const audit = obj({
  id: str, client_id: id, actor_id: id, source: choice('api','mcp','session','policy'),
  operation: str, status: str, input_version_ids: array(id), target_id: nullable(id),
  request_hash: nullable(str), created_at: timestamp,
}, ['id','client_id','actor_id','source','operation','status','input_version_ids','target_id','request_hash','created_at']);
const security = [{ externalBearer: [] }];
const request = { oneOf: names.map(name => ({
  ...obj({ name: choice(name), arguments: schema(operations[name].input) }, ['name', 'arguments']),
  description: operations[name].description, additionalProperties: false,
})) };
const rpc = obj({ jsonrpc: choice('2.0'), method: str, params: obj() }, ['jsonrpc','method']);

const decision = { id, status:choice('pending','accepted','rejected'),operation_hash:str,version_id:id,result_version_id:nullable(id) };
const editFields={ ...decision,client_id:id,label:str,created_at:timestamp,reviewed_by:nullable(id),reviewed_at:nullable(timestamp),
  rationale:str,before_text:str,after_text:str,kind:str,current_head:bool,available:bool };
export const externalContracts: ContractMap = {
  'GET /projects/:projectId/external-edits': {
    summary: 'Inspect project edits proposed to this user or manager',response: {200:list(obj(editFields,Object.keys(editFields)))},
  },
  'POST /projects/:projectId/external-edits/:id/review': {
    summary:'Accept a pinned delta or reject it without affecting the file',
    body:obj({action:choice('accept','reject'),operation_hash:str},['action','operation_hash']),
    response:{200:obj(decision,Object.keys(decision))},
  },
  [`POST ${base}`]: {
    summary: 'Issue an expiring project-scoped client. The bearer token is returned once.',
    body: schema(issueSchema), response: { 201: obj({ client: record, token: str }, ['client','token']) },
  },
  [`GET ${base}`]: { summary: 'List your clients or manage all project grants', response: { 200: list(record) } },
  [`DELETE ${base}/:client`]: { summary: 'Revoke a client immediately', response: { 200: ok } },
  [`GET ${base}/:client/audit`]: {
    summary: 'Read up to 100 audit events before a decimal ID', querystring: obj({ before: str }), response: { 200: list(audit) },
  },
  'POST /external/call': {
    summary: 'Invoke one delegated operation using the same authorization as MCP', security, body: request,
    response: { 200: obj({ result: obj() }, ['result']), 422: error },
  },
  'POST /external/mcp': {
    summary: 'MCP Streamable HTTP, stateless', security, body: rpc,
    description: 'Send Accept: application/json, text/event-stream. Ferae uses JSON responses and empty notification receipts. No session stream, subscriptions or resumable event IDs.',
    produces: ['application/json', 'text/event-stream'], response: { 200: obj(), 202: { type: 'null', description: 'Notification accepted without a response body' } },
  },
};
