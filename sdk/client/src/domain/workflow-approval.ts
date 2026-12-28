import type { components, operations } from '../generated-api.js';
import { DomainError } from './client.js';

type Job = components['schemas']['Job'];
type Launch = operations['post_projects__projectId_visual_workflows_runs']['requestBody']['content']['application/json'];
type Binding = Extract<Launch['bindings'][number], { kind: 'approval' | 'executor' | 'agent' }>;
type Diagram = operations['get_projects__projectId_visual_workflows__id']['responses'][200]['content']['application/json'];
type Operation = Extract<Diagram['visual']['nodes'][number]['op'], { kind: Binding['kind'] | 'publish' }>;
type FilePin = { document_id: string; revision_id: string; filename: string };
type KnowledgePage = operations['post_projects__projectId_knowledge_search']['responses'][200]['content']['application/json'];
type KnowledgePin = Pick<KnowledgePage['items'][number], 'entry_id' | 'version' | 'content_hash'>;
interface Input {
  source: string;
  output: Record<string, unknown>;
  file?: FilePin;
  /** Present only for a direct search wired to the model, including [] for no matches. */
  knowledge?: KnowledgePin[];
}
type Arm = 'yes' | 'no';

export interface WorkflowApproval {
  readonly job_id: string;
  readonly project_id: string;
  readonly event_cursor: string;
  readonly node: string;
  readonly operation_hash: string;
  readonly preview: {
    op: Operation;
    binding: Binding | null;
    policy: string;
    inputs: Input[];
    conditions: { source: string; required: Arm; observed: Arm }[];
    provider_revision_id?: string;
    execution_approval?: { mode: 'each' | 'budget'; request_id?: string };
  };
}

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const digest = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const nodeId = (v: unknown): v is string => typeof v === 'string' && /^n[1-9][0-9]{0,3}$/.test(v);
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
const invalid = (): never => { throw new DomainError(502, 'invalid_workflow_approval'); };

function operation(v: unknown): v is Operation {
  return object(v) && (v.kind === 'agent' || v.kind === 'executor' || v.kind === 'publish' ||
    (v.kind === 'approval' && (v.mode === 'manual' || v.mode === 'authorized')));
}

function matches(v: unknown, node: string, op: Operation): v is Binding | null {
  if (op.kind === 'publish') return v === null;
  if (!object(v) || v.node !== node || v.kind !== op.kind) return false;
  if (op.kind === 'approval') return v.automatic === false;
  if (op.kind === 'agent') return text(v.provider_id) && text(v.question) &&
    typeof v.model_calls === 'number' && Number.isInteger(v.model_calls) && v.model_calls > 0 && v.model_calls <= 6;
  return [v.tool, v.version, v.environment, v.output_kind].every(text) &&
    (v.approval_id === undefined || text(v.approval_id));
}

function input(value: unknown, files: unknown): Input {
  if (!object(value) || !nodeId(value.source) || !object(value.output)) return invalid();
  const { source, output } = value;
  if (nodeId(output.file_node) && object(files)) {
    const file = files[output.file_node];
    if (!object(file) || !text(file.document_id) || !text(file.revision_id) || !text(file.filename)) return invalid();
    return { source, output, file: { document_id: file.document_id, revision_id: file.revision_id, filename: file.filename } };
  }
  if (output.file_node !== undefined || (!Number.isFinite(output.value) &&
    ![output.report, output.child_id, output.version_id].some(text))) return invalid();
  return { source, output };
}

// Resolve the extra input against the actual graph. An arbitrary count or
// a search behind a condition must never authorize sending its results.
function agentInputs(inputs: Input[], visual: unknown, target: string) {
  const file = inputs.find(i => i.file);
  if (!file || inputs.length > 2 || file.output.references !== undefined) return invalid();
  if (visual === undefined && inputs.length === 1) return; // Older file-only snapshots.
  if (!object(visual) || !Array.isArray(visual.nodes) || !Array.isArray(visual.edges)) return invalid();
  const edges = visual.edges.filter(e => object(e) && e.target === target && e.when === undefined);
  if (edges.length !== inputs.length || inputs.some(i => !edges.some(e => e.source === i.source))) return invalid();
  const kind = visual.nodes.find(n => object(n) && n.id === file.source)?.op?.kind;
  if (kind !== 'approval' && (kind !== 'file' || file.output.file_node !== file.source)) return invalid();
  const search = inputs.find(i => i !== file);
  if (!search) return;
  if (search.file || search.source === file.source) return invalid();
  const op = visual.nodes.find(n => object(n) && n.id === search.source)?.op;
  const refs = search.output.references;
  if (op?.kind !== 'knowledge' || !Number.isInteger(op.limit) || op.limit < 1 || op.limit > 4 ||
    !Array.isArray(refs) || refs.length > op.limit || refs.length !== search.output.value) return invalid();
  search.knowledge = refs.map(ref => {
    if (!object(ref) || Object.keys(ref).length !== 3 || typeof ref.entry_id !== 'string' ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(ref.entry_id) ||
      typeof ref.version !== 'number' || !Number.isInteger(ref.version) || ref.version < 1 || ref.version > 2147483647 ||
      !digest(ref.content_hash)) return invalid();
    return { entry_id: ref.entry_id, version: ref.version, content_hash: ref.content_hash };
  });
  if (new Set(search.knowledge.map(ref => ref.entry_id)).size !== refs.length) return invalid();
}

function gate(v: unknown): WorkflowApproval['preview']['conditions'][number] {
  if (!object(v) || !nodeId(v.source) || (v.required !== 'yes' && v.required !== 'no') ||
    (v.observed !== 'yes' && v.observed !== 'no') || v.observed !== v.required) return invalid();
  return { source: v.source, required: v.required, observed: v.observed };
}

// Job.progress is deliberately open for other job kinds. Fail closed on a
// malformed pending review and never infer an action from a terminal snapshot.
export function pendingApproval(job: Job): WorkflowApproval | undefined {
  if (job.status !== 'queued' || job.progress?.stage !== 'waiting_approval') return;
  const { project_id, event_cursor, payload } = job;
  const { node, operation_hash, preview } = job.progress;
  if (job.kind !== 'workflow' || !project_id || !event_cursor || !/^[1-9][0-9]*$/.test(event_cursor) ||
    !nodeId(node) || !digest(operation_hash) || !object(preview)) return invalid();
  const { op, binding, policy, conditions = [], inputs } = preview;
  if (!operation(op) || !matches(binding, node, op) || !digest(policy) ||
    !Array.isArray(conditions) || !Array.isArray(inputs) || !inputs.length) return invalid();
  const provider = op.kind === 'agent' && object(payload?.providers) ? payload.providers[node] : undefined;
  if (op.kind === 'agent' && !text(provider)) return invalid();
  const execution = preview.execution_approval;
  if (execution !== undefined && (!object(execution) || op.kind !== 'executor' ||
    binding?.kind !== 'executor' || binding.approval_id || payload?.external_client_id ||
    (execution.mode !== 'each' && execution.mode !== 'budget') ||
    (execution.request_id !== undefined && (!text(execution.request_id) ||
      !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(execution.request_id))))) return invalid();
  const selected = inputs.map(value => input(value, payload?.files));
  if (op.kind === 'agent') agentInputs(selected, payload?.visual, node);
  if ((op.kind !== 'executor' && op.kind !== 'agent' && selected.length !== 1) ||
    (op.kind === 'executor' && selected.some(i => !text(i.output.version_id))) ||
    (op.kind === 'publish' && !text(selected[0]?.output.report))) return invalid();
  return Object.freeze({
    job_id: job.id, project_id, event_cursor, node, operation_hash,
    preview: { op, binding, policy, inputs: selected, conditions: conditions.map(gate),
      ...(text(provider) && { provider_revision_id: provider }),
      ...(execution && { execution_approval: {
        mode: execution.mode as 'each' | 'budget',
        ...(text(execution.request_id) && { request_id: execution.request_id }),
      } }) },
  });
}
