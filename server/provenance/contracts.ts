import { array, bool, choice, id, integer, nullable, obj, str, timestamp, type ContractMap } from '../api-schema.js';

export const path = '/projects/:projectId/provenance/:id';
const run = {
  id, tool: str, version: str, environment: str, submitted_at: timestamp, execution_ms: nullable(integer),
};
const version = {
  id, artifact_id: id, kind: str, author_id: id,
  head_id: id, parent_id: nullable(id), input_version_ids: array(id),
  sha256: str, byte_size: integer, sealed_at: timestamp,
  origin: choice('upload', 'client_upload', 'client_edit', 'executor', 'workflow', 'agent'),
  run: nullable(obj(run, Object.keys(run))),
  checks: array(obj({ constraint_id: id, revision: integer, source_version_id: id }, ['constraint_id', 'revision'])),
  relation: choice('selected', 'upstream', 'downstream', 'dependency'),
  stale_input_ids: array(id),
};
const scope = choice('impact', 'inputs');
const graph = { project_id: id, version_id: id, scope, can_write: bool, nodes: array(obj(version, Object.keys(version))) };

export const provenanceContracts: ContractMap = {
  [`GET ${path}`]: {
    summary: 'Inspect actual sealed inputs and affected versions in this project',
    description: 'impact (default) includes downstream outputs and their dependencies. inputs limits the graph to the selected version and its inputs. The 512-version limit fails explicitly. Head and parent pointers are not dependency edges. Only executor nodes carry a replayable run. Shared agent results, published workflow reports and reviewed client edits expose no private job or approval data.',
    querystring: obj({ scope }),
    response: { 200: obj(graph, Object.keys(graph)) },
  },
};
