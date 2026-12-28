import { array, bool, choice, id, integer, nullable, obj, ok, str, timestamp, type ContractMap } from '../api-schema.js';

const target = { path: str, kind: str, object_id: str };
const range = { start: integer, end: integer };
const object = { kind: str, object_id: str, ...range };
const rule = obj({ revision_id: id, target: obj(target, Object.keys(target)), job_id: id }, ['revision_id','target']);
const boundary = { ...target, id, revision_id: id, job_id: nullable(id), status: choice('protected','needs_confirmation'),
  anchor: obj({ ...range, excerpt: str }, ['start','end','excerpt']), locations: array(obj(range, Object.keys(range))) };
const context = obj({ revision_id: id, paths: array(str), path: str, objects: array(obj(object, Object.keys(object))),
  unavailable: array(str), boundaries: array(obj(boundary, Object.keys(boundary))) }, ['revision_id','paths','boundaries']);
const change = { ...target, replacement: str };
const input = obj({ revision_id: id, groups: array(obj({ id: str, changes: array(obj(change, Object.keys(change))) }, ['id','changes'])) },
  ['revision_id','groups']);
const summary = { id, revision_id: id, job_id: nullable(id), applied_revision_id: nullable(id), accepted_groups: nullable(array(str)) };
const diff = { ...change, ...range, before: str };
const group = { id: str, selectable: bool, changes: array(obj(diff, Object.keys(diff))),
  conflicts: array(obj({ boundary_id: nullable(id), path: str, kind: str, object_id: str, reason: choice('protected','needs_confirmation','invalid_result') },
    ['boundary_id','path','reason'])) };
const proposal = { ...summary, current_revision_id: id, status: choice('pending','applied','stale'), groups: array(obj(group, Object.keys(group))) };
const review = obj(proposal, Object.keys(proposal));
const created = obj({ id }, ['id']);
export const editContracts: ContractMap = {
  'GET /documents/:id/edit-context': { summary: 'Inspect source objects and current agent boundaries, optionally for one task',
    querystring: obj({ path: str, job_id: id }), response: { 200: context } },
  'POST /documents/:id/edit-boundaries': { summary: 'Protect a source object for all agent edits or a specific job', body: rule, response: { 200: created } },
  'PUT /documents/:id/edit-boundaries/:boundaryId': { summary: 'Reconfirm an anchor and scope', body: rule, response: { 200: created } },
  'DELETE /documents/:id/edit-boundaries/:boundaryId': { summary: 'Remove an agent edit boundary', response: { 200: ok } },
  'POST /documents/:id/edit-proposals': { summary: 'Propose atomic change groups against the current revision', body: input, response: { 200: review } },
  'GET /documents/:id/edit-proposals': { summary: 'List the latest 100 source proposals',
    response: { 200: obj({ items: array(obj({ ...summary, created_at: timestamp }, Object.keys(summary))) }, ['items']) } },
  'GET /documents/:id/edit-proposals/:proposalId': { summary: 'Review pinned changes and current conflicts', response: { 200: review } },
  'POST /documents/:id/edit-proposals/:proposalId/accept': { summary: 'Apply selected groups together after revalidation',
    body: obj({ groups: array(str) }, ['groups']), response: { 200: obj({ revision_id: id, job_id: id }, ['revision_id','job_id']) } },
};
