import { z } from 'zod';
import { array, bool, id, obj, str, type ContractMap } from '../../api-schema.js';
import { actionSchema, budgetSchema, groupSchema, resultSchema, specSchema } from './policy.js';

const schema = (value: z.ZodType) => z.toJSONSchema(value, { target: 'openapi-3.0' });
const groupInfo = z.strictObject({
  id: z.uuid(), project_id: z.uuid(), goal: z.string(), mode: z.enum(['graph', 'dynamic']),
  max_concurrency: z.int(), status: z.enum([
    'running', 'waiting_approval', 'paused', 'unknown', 'cancelled', 'succeeded', 'partial', 'failed',
  ]),
  revision: z.int(), event_cursor: z.string(), created_at: z.iso.datetime(), updated_at: z.iso.datetime(),
});
const meter = budgetSchema.extend({ wall_seconds: z.int().nonnegative() });
const taskInfo = specSchema.extend({
  run_id: z.uuid(),
  status: z.enum(['pending', 'ready', 'running', 'waiting_external', 'waiting_approval',
    'paused', 'unknown', 'blocked', 'cancelled', 'succeeded', 'failed']),
  stage: z.string(), attempts: z.int(), provider_revision_id: z.uuid().nullable(),
  started_at: z.iso.datetime().nullable(), finished_at: z.iso.datetime().nullable(),
  error_code: z.string().nullable(), result: resultSchema.nullable(),
  retry_blocked_by: z.enum(['budget_exhausted', 'retry_limit']).optional(),
  reconciliation: z.strictObject({
    mode: z.enum(['lookup', 'lookup_or_replay', 'unavailable', 'expired']),
    expires_at: z.iso.datetime().optional(),
  }).optional(),
  usage: meter.partial(), charged: meter, budget: budgetSchema,
});
const details = groupInfo.extend({
  review_pending: z.boolean().optional(),
  tasks: z.array(taskInfo), budget: budgetSchema, charged: meter,
});
const group = schema(details.extend({ tasks: z.array(taskInfo.omit({ memory: true })) }));
const event = schema(z.strictObject({
  cursor: z.string(), task_key: z.string().nullable(), kind: z.string(),
  stage: z.string().nullable(), created_at: z.iso.datetime({ offset: true }),
}));
const cursor = obj({ cursor: str });

export const agentContracts: ContractMap = {
  'POST /projects/:projectId/agent-groups': {
    summary: 'Queue a private, project-scoped agent graph or a constrained planner',
    headers: obj({ 'idempotency-key': { ...str, minLength: 1, maxLength: 200 } }, ['idempotency-key']),
    body: schema(groupSchema), response: { 202: group },
  },
  'GET /projects/:projectId/agent-groups': {
    summary: 'List up to 100 of my task groups, newest first',
    querystring: obj({ before: id }),
    response: { 200: obj({ items: array(schema(groupInfo)) }, ['items']) },
  },
  'GET /agent-groups/:id': {
    summary: 'Read the current task group, selected context, results, usage and outstanding reservations',
    querystring: obj({ include_memory: { ...bool, default: false } }),
    response: { 200: schema(details) },
  },
  'POST /agent-groups/:id/actions': {
    summary: 'Control a group or a task at the specified revision. Replaying the same action is safe.',
    body: schema(actionSchema), response: { 200: group },
  },
  'GET /agent-groups/:id/history': {
    summary: 'Read up to 200 events strictly after the cursor, in sequence',
    querystring: cursor,
    response: { 200: obj({ items: array(event), has_more: bool }, ['items', 'has_more']) },
  },
  'GET /agent-groups/:id/events': {
    summary: 'Subscribe to durable agent events. Last-Event-ID takes precedence over cursor.',
    headers: obj({ 'last-event-id': str }), querystring: cursor,
    produces: ['text/event-stream'], response: { 200: str },
  },
};
