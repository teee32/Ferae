import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  array,
  bool,
  choice,
  id,
  integer,
  list,
  nullable,
  obj,
  str,
  timestamp,
  type ContractMap,
} from '../api-schema.js';
import { requireUser } from '../auth.js';
import { HttpError } from '../errors.js';
import { uuid } from '../validation.js';
import { agentSource, approveBatch, batchApproval, decideApproval, listApprovals, requestApproval, decision } from './approvals.js';
import { ruleSchema } from './rules.js';
import { listConstraints, proposal, proposeConstraint, review, reviewConstraint } from './service.js';

const constraints = '/projects/:projectId/constraints';
const approvals = '/projects/:projectId/run-approvals';
const input = (s: z.ZodType) => z.toJSONSchema(s, { target: 'openapi-3.0', io: 'input' });
const event = obj({ action: str, actor_id: id, reason: str, created_at: timestamp }, [
  'action',
  'actor_id',
  'reason',
  'created_at',
]);
const fields = {
  project_id: id,
  constraint_id: id,
  revision: integer,
  author_id: id,
  client_id: nullable(id),
  title: str,
  status: choice('draft', 'proposed', 'active', 'superseded', 'disabled', 'rejected'),
  rule: z.toJSONSchema(ruleSchema, { target: 'openapi-3.0' }),
  created_at: timestamp,
};
const revision = obj({ ...fields, latest: integer, events: nullable(array(event)) }, Object.keys(fields));
const operation = obj(
  {
    agent: input(agentSource),
    tool: str,
    version: str,
    environment: str,
    input_version_ids: array(id),
    kind: str,
    artifact_id: nullable(id),
    expected_version_id: nullable(id),
  },
  ['tool', 'version', 'environment', 'input_version_ids', 'kind'],
);
const summary = {
  id,
  status: choice('pending', 'approved', 'rejected', 'revoked'),
  expires_at: nullable(timestamp),
  max_runs: integer,
  used_runs: integer,
};
const approval = obj(summary, Object.keys(summary));
const record = {
  ...summary,
  project_id: id,
  user_id: id,
  client_id: nullable(id),
  operation,
  checks: array(obj({ constraint_id: id, revision: integer }, ['constraint_id', 'revision'])),
  created_at: timestamp,
  events: array(event),
  runs: array(id),
  agent_runs: array(id),
};

export const constraintContracts: ContractMap = {
  [`GET ${constraints}`]: {
    summary: 'Active project constraints, or the full audit trail',
    querystring: obj({ history: choice('true', 'false') }),
    response: { 200: list(revision) },
  },
  [`POST ${constraints}`]: {
    summary: 'Save a draft or propose a new immutable constraint revision',
    body: input(proposal),
    response: { 200: revision },
  },
  [`POST ${constraints}/:id/review`]: {
    summary: 'Submit, approve, reject or disable a specific revision',
    body: input(review),
    response: { 200: revision },
  },
  [`GET ${approvals}`]: {
    summary: 'Review pending operations, budgets and recorded decisions',
    querystring: obj({
      id, status: summary.status, limit: { ...integer, minimum: 1, maximum: 200, default: 200 },
      offset: { ...integer, minimum: 0, maximum: 2147483647, default: 0 },
    }),
    response: { 200: obj({ items: array(obj(record, Object.keys(record))), total: integer, has_more: bool }, ['items','total']) },
  },
  [`POST ${approvals}`]: {
    summary: 'Request permission for a concrete executor run or a fixed-input Agent tool',
    body: operation,
    response: { 200: approval },
  },
  [`POST ${approvals}/approve-batch`]: {
    summary: 'Approve two to five of your own exact operations once each in a single transaction',
    body: input(batchApproval),
    response: { 200: obj({ items: array(approval) }, ['items']) },
  },
  [`POST ${approvals}/:id/review`]: {
    summary: 'Approve a bounded run budget, reject or revoke',
    body: input(decision),
    response: { 200: approval },
  },
};
type Project = { Params: { projectId: string } };
type ById = { Params: { projectId: string; id: string } };
export async function registerConstraints(app: FastifyInstance) {
  const rules = '/api/v1' + constraints,
    requests = '/api/v1' + approvals;
  app.get<Project & { Querystring: { history?: string } }>(rules, (req) => {
    const user = requireUser(req);
    if (req.query.history !== undefined && !['true', 'false'].includes(req.query.history)) {
      throw new HttpError(400, 'invalid_history', 'history 仅支持 true 或 false');
    }
    return listConstraints(user, uuid(req.params.projectId), req.query.history !== 'true');
  });
  app.post<Project>(rules, (req) => proposeConstraint(requireUser(req), uuid(req.params.projectId), req.body));
  app.post<ById>(rules + '/:id/review', (req) =>
    reviewConstraint(requireUser(req), uuid(req.params.projectId), uuid(req.params.id), req.body),
  );
  app.get<Project>(requests, (req) => listApprovals(requireUser(req), uuid(req.params.projectId), req.query));
  app.post<Project>(requests, (req) => requestApproval(requireUser(req), uuid(req.params.projectId), req.body));
  app.post<Project>(requests + '/approve-batch', (req) =>
    approveBatch(requireUser(req), uuid(req.params.projectId), req.body),
  );
  app.post<ById>(requests + '/:id/review', (req) =>
    decideApproval(requireUser(req), uuid(req.params.projectId), uuid(req.params.id), req.body),
  );
}
