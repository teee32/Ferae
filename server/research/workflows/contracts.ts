import { visualContracts } from './visual/contracts.js';
import { z } from 'zod';
import { array, bool, choice, id, integer, job, nullable, obj, str, timestamp, version, type ContractMap } from '../../api-schema.js';
import { copy, create, definition, run, templateVersion, update } from './definition.js';

const schema = (value: z.ZodType) => z.toJSONSchema(value, { target: 'openapi-3.0' });
const base = '/projects/:projectId/workflows';
const template = schema(definition.extend({ id: z.uuid(), project_id: z.uuid(), source_job_id: z.uuid().nullable(), version: templateVersion }));
const summary = obj({ id, name: str, version, created_at: timestamp }, ['id', 'name', 'version', 'created_at']);
const field = { type: choice('file', 'text', 'option', 'number'), label: str, min: integer, max: integer,
  accepts: choice('table', 'pair'), options: array(str) };
const tools = { tool: str, version, available: bool };
const spec = obj({ ...tools, title: str, output: str, fields: { type: 'object', additionalProperties: obj(field, ['type', 'label']) } },
  ['tool', 'version', 'available', 'title', 'output', 'fields']);

export const workflowContracts: ContractMap = {
  ...visualContracts,
  [`GET ${base}`]: { summary: 'List my templates and the registered step catalog',
    response: { 200: obj({ items: array(summary), tools: array(spec) }, ['items', 'tools']) } },
  [`GET ${base}/runs`]: { summary: 'List accessible workflow and reusable research jobs',
    querystring: obj({ offset: integer }), response: { 200: obj({ has_more: bool, items: array(obj({
      id, kind: str, name: str, version: nullable(version), status: str, created_at: timestamp,
    }, ['id', 'kind', 'name', 'version', 'status', 'created_at'])) }, ['items', 'has_more']) } },
  [`GET ${base}/runs/:id/draft`]: { summary: 'Extract supported successful steps from my private job',
    response: { 200: schema(definition) } },
  [`POST ${base}/runs`]: { summary: 'Queue CSV charting or run an immutable template version',
    headers: obj({ 'idempotency-key': { ...str, minLength: 1, maxLength: 200 } }, ['idempotency-key']),
    body: schema(run), response: { 202: job } },
  [`POST ${base}/templates`]: { summary: 'Save selected steps from a job', body: schema(create), response: { 201: template } },
  [`GET ${base}/templates/:id`]: { summary: 'Read an immutable template version (latest by default)',
    querystring: obj({ version: schema(templateVersion) }), response: { 200: template } },
  [`PUT ${base}/templates/:id`]: { summary: 'Append a version if the current version matches',
    body: schema(update), response: { 200: template } },
  [`POST ${base}/templates/:id/preview`]: { summary: 'Preview portable steps and required bindings in a target project',
    body: schema(copy), response: { 200: obj({ draft: schema(definition), environment: str,
      tools: array(obj(tools, ['tool', 'version', 'available'])),
      bindings: array(obj({ parameter: str, ...field }, ['parameter', 'type', 'label'])),
    }, ['draft', 'environment', 'tools', 'bindings']) } },
  [`POST ${base}/templates/:id/copy`]: { summary: 'Copy a sanitized template into another project without authority or files',
    body: schema(copy), response: { 201: template } },
};
