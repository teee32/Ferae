import { z } from 'zod';
import { array, id, integer, job, nullable, obj, str, timestamp, type ContractMap } from '../../../api-schema.js';
import { templateVersion } from '../definition.js';
import { change, command, convert, createDiagram, diagram, launch, memory, pageCursor, propose, reviseDiagram } from './definition.js';

export const base = '/projects/:projectId/visual-workflows';
export const memoryBase = '/projects/:projectId/workflow-memory';
export const runBase = '/jobs/:id/visual-workflow';
const schema = (type: z.ZodType) => z.toJSONSchema(type, { target: 'openapi-3.0' });
const summary = diagram.pick({ id: true, name: true, version: true });
const page = obj({ before: schema(pageCursor), limit: { ...integer, minimum: 1, maximum: 100, default: 100 } });
const listings = z.strictObject({
  items: z.array(summary),
  next: pageCursor.optional(),
  runs: z.array(summary.extend({ status: z.string(), stage: z.string(), created_at: z.iso.datetime() })),
});
const decision = obj({ actor_id: id, node_id: nullable(str), action: str, operation_hash: nullable(str), created_at: timestamp,
  revoked_at: nullable(timestamp), child_id: nullable(id), approval_id: nullable(id) },
  ['actor_id', 'node_id', 'action', 'operation_hash', 'created_at']);
const created = { 201: schema(diagram) };
const read = { 200: schema(diagram) };
export const visualContracts: ContractMap = {
  [`GET ${base}`]: { summary: 'My visual templates and recent accessible runs', querystring: page, response: { 200: schema(listings) } },
  [`POST ${base}`]: { summary: 'Save my parameterized diagram', body: schema(createDiagram), response: created },
  [`GET ${base}/:id`]: { summary: 'Read my diagram version', querystring: obj({ version: schema(templateVersion) }), response: read },
  [`PUT ${base}/:id`]: { summary: 'Append a version at the current head', body: schema(reviseDiagram), response: read },
  [`POST ${base}/runs`]: {
    summary: 'Bind inputs and run a pinned diagram, optionally reusing unaffected steps',
    headers: obj({ 'idempotency-key': { ...str, minLength: 1, maxLength: 200 } }, ['idempotency-key']),
    body: schema(launch), response: { 202: job },
  },
  [`GET ${runBase}`]: { summary: 'Read my pinned run and review history',
    response: { 200: obj({ job, decisions: array(decision) }, ['job', 'decisions']) } },
  [`POST ${runBase}`]: { summary: 'Pause, resume, request an execution permit or approve the exact pending operation',
    body: schema(command), response: { 200: job } },
  [`GET ${memoryBase}`]: { summary: 'My proposed or adopted procedures in this project', querystring: page,
    response: { 200: obj({ items: array(schema(memory)), next: schema(pageCursor) }, ['items']) } },
  [`POST ${memoryBase}`]: { summary: 'Propose a procedure or extract a successful diagram without bindings',
    body: schema(propose), response: { 201: schema(memory) } },
  [`PUT ${memoryBase}/:id`]: { summary: 'Edit, adopt or remove a procedure',
    body: schema(change), response: { 200: schema(memory) } },
  [`POST ${memoryBase}/:id/template`]: { summary: 'Create my unbound template in an accessible project',
    body: schema(convert), response: created },
};
