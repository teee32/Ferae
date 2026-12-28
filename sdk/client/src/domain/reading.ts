// Browser adapter for Ferae projects and durable runs.
// Keep its project, run, artifact and version IDs intact, including across retries.
import { DomainError } from './client.js';
import { legacyEvents, type ProjectEvents } from './streams.js';
import { pendingApproval, type WorkflowApproval } from './workflow-approval.js';
export type { WorkflowApproval } from './workflow-approval.js';
import { projectAgents } from './agents.js';
import type { components as HandoffTypes } from './handoff.generated.js';
import type { components as Core, operations } from '../generated-api.js';
import type { components } from './reading.generated.js';

export type Handoff = HandoffTypes['schemas']['Handoff'];
export type HandoffEdit = HandoffTypes['schemas']['HandoffEdit'];
type Thread = operations['post_threads']['responses'][201]['content']['application/json'];
type ThreadDetail = operations['get_threads__id']['responses'][200]['content']['application/json'];
type Turn = operations['post_threads__id_messages'];
type TurnInput = Turn['requestBody']['content']['application/json'];
type TurnResult = Turn['responses'][202]['content']['application/json'];
type Question = operations['post_conversations']['requestBody']['content']['application/json'];
type Job = Core['schemas']['Job'];
export type RunCancellation = Ok<'post_jobs__id_cancel'> & { kind: 'external_run'; project_id: string };
type Steps = operations['get_jobs__id_steps']['responses'][200]['content']['application/json'];
type JobInput = operations['post_jobs']['requestBody']['content']['application/json'];
export type ResearchInput = Required<Pick<JobInput, 'document_id' | 'revision_id'>> &
  Pick<JobInput, 'provider_id'> & Pick<NonNullable<JobInput['payload']>, 'budget' | 'plugins' | 'knowledge' | 'expected_provider_revision_id'> & { question: string };
type Installations = operations['get_plugins']['responses'][200]['content']['application/json'];
type Schemas = components['schemas'];
type Version = Schemas['Version'];
type Run = Schemas['Run'];
type Target = { kind: string; input_version_ids?: string[]; base?: Pick<Version, 'artifact_id' | 'id'> };
type Body<K extends keyof operations> = operations[K] extends {
  requestBody: { content: { 'application/json': infer V } }
} ? V : never;
type Ok<K extends keyof operations> = operations[K] extends {
  responses: { 200: { content: { 'application/json': infer V } } }
} ? V : never;
type Created<K extends keyof operations> = operations[K] extends {
  responses: { 201: { content: { 'application/json': infer V } } }
} ? V : never;
const uuid = (id: string) => {
  if (!/^[a-f0-9-]{36}$/i.test(id)) throw new DomainError(400, 'invalid_id');
  return id.toLowerCase();
};
async function sha(bytes: Uint8Array<ArrayBuffer>) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

// Shared project and workspace transport. Both use Ferae sessions and
// reject redirects, including during installation and grant changes.
export interface ReadingConnection {
  api?: string;
  headers?: HeadersInit;
  signal?: AbortSignal;
  /** Optional transport supplied by a session-bound Ferae client. */
  request?: (path: string, init?: RequestInit) => Promise<Response>;
  events?: ProjectEvents;
}
export function readingTransport({ api = '/api/v1', headers, signal: lifetime, request: send, events: subscribe }: ReadingConnection = {}) {
  // Snapshot credentials before the first asynchronous step. One client can
  // upload many chunks or resume a stream while its caller replaces headers.
  const initial = new Headers(headers);
  async function request(path: string, options: RequestInit = {}) {
    const fields = new Headers(initial);
    new Headers(options.headers).forEach((value, name) => {
      if (['x-csrf-token', 'cookie', 'origin'].includes(name) && initial.has(name) && initial.get(name) !== value) {
        throw new DomainError(400, 'session_binding_changed');
      }
      fields.set(name, value);
    });
    // Keep both the caller's per-request cancellation (including streams)
    // and the lifetime of the project client for multi-step uploads.
    const signal = lifetime && options.signal ? AbortSignal.any([lifetime, options.signal])
      : lifetime ?? options.signal ?? null;
    signal?.throwIfAborted();
    const response = await (send ?? fetch)(api + path, {
      ...options, headers: fields, signal, redirect: 'error', credentials: 'same-origin',
    });
    signal?.throwIfAborted();
    if (!response.ok) {
      const detail = (await response.json().catch(() => ({}))).error;
      throw new DomainError(response.status, detail?.code ?? 'http_error', detail?.message ?? response.statusText);
    }
    return response;
  }
  async function get<T>(path: string): Promise<T> { return (await request(path)).json(); }
  function list<T>(path: string, query: Record<string, string | number | undefined> = {}) {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) if (value !== undefined) params.set(name, String(value));
    return get<T>(path + (params.size ? '?' + params : ''));
  }
  async function post<T>(path: string, body?: object, key?: string): Promise<T> {
    return (await request(path, {
      method: 'POST',
      headers: { ...(key && { 'idempotency-key': key }), ...(body && { 'content-type': 'application/json' }) },
      body: body ? JSON.stringify(body) : null,
    })).json();
  }
  async function put<T>(path: string, body: object): Promise<T> {
    return (await request(path, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })).json();
  }
  const events: ProjectEvents = subscribe ? (path, { cursor, signal }) => subscribe(api + path, {
    cursor, signal: lifetime && signal ? AbortSignal.any([lifetime, signal]) : lifetime ?? signal,
  }) : legacyEvents(request);
  return { request, get, post, list, put, events };
}

export function connectReading({ project_id: projectId, ...connection }: ReadingConnection & { project_id: string }) {
  // PostgreSQL returns UUIDs in lower case, including after a successful POST.
  // Canonicalize the caller's scope before the request and the ownership check.
  const project_id = uuid(projectId);
  const project = '/projects/' + project_id;
  const { request, get, post, list, put, events } = readingTransport(connection);
  const knowledge = project + '/knowledge', constraints = project + '/constraints';
  const approvals = project + '/run-approvals', edits = project + '/external-edits';
  const diagrams = project + '/visual-workflows', methods = project + '/workflow-memory';
  function scoped<T extends { project_id?: string | null }>(item: T) {
    if (item.project_id !== project_id) throw new DomainError(404, 'not_found');
    return item;
  }
  const version = async (id: string) => scoped(await get<Version>('/artifact-versions/' + uuid(id)));
  function runReceipt(id: string, run: Run) {
    if (run?.id !== id) throw new DomainError(409, 'run_receipt_mismatch');
    return scoped(run);
  }
  async function task(id: string) {
    const key = uuid(id);
    return runReceipt(key, await get<Run>('/runs/' + key));
  }
  async function thread(id: string, limit = 100) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new DomainError(400, 'invalid_limit');
    const detail = await get<ThreadDetail>('/threads/' + uuid(id) + '?limit=' + limit);
    scoped(detail.thread);
    return detail;
  }
  function checkWorkflow(job: Job) {
    if (job.kind !== 'workflow') throw new DomainError(404, 'task_not_found');
    return scoped(job);
  }
  async function workflow(id: string) {
    const response = await get<Ok<'get_jobs__id_visual_workflow'>>('/jobs/' + uuid(id) + '/visual-workflow');
    checkWorkflow(response.job);
    return response;
  }
  async function currentReview(review: WorkflowApproval) {
    const { job_id, node, operation_hash, event_cursor } = scoped(review);
    const current = pendingApproval((await workflow(job_id)).job);
    if (!current || current.job_id !== job_id || current.event_cursor !== event_cursor ||
        current.node !== node || current.operation_hash !== operation_hash) {
      throw new DomainError(409, 'workflow_changed', '审批已变化，请重新核对当前操作');
    }
    return current;
  }
  function checkResearch(job: Job) {
    if (job.kind !== 'research_task') throw new DomainError(404, 'task_not_found');
    return scoped(job);
  }
  const researchTask = async (id: string) => checkResearch(await get<Job>('/jobs/' + uuid(id)));
  async function* watch<T extends Job | Run>(path: string, kind: 'run' | 'job', check: (item: T) => T, cursor: string, signal?: AbortSignal) {
    const id = path.split('/').at(-1)?.toLowerCase();
    for await (const frame of events(path + '/events', { cursor, signal })) {
      if (frame.type !== kind) continue;
      const snapshot = check(frame.data as T);
      if (snapshot.id !== id || (frame.id && snapshot.event_cursor !== frame.id)) {
        throw new DomainError(502, 'invalid_snapshot');
      }
      yield snapshot;
    }
  }
  const target = ({ kind, base, input_version_ids }: Target) => ({
    project_id, kind, input_version_ids: input_version_ids ?? [],
    artifact_id: base?.artifact_id ?? null, expected_version_id: base?.id ?? null,
  });
  async function save(input: Target, content: string | Uint8Array, key: string = crypto.randomUUID()) {
    const data = typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content);
    const row = scoped(await post<Version>('/artifact-uploads', {
      ...target(input), byte_size: data.byteLength, sha256: await sha(data),
    }, key));
    if (row.sealed_at) return row;
    const path = '/artifact-uploads/' + uuid(row.id);
    const received = new Set(row.received_chunks);
    if (!(row.chunk_bytes > 0)) throw new DomainError(502, 'invalid_chunk_size');
    for (let offset = 0, index = 0; offset < data.byteLength; offset += row.chunk_bytes, index++) {
      if (received.has(index)) continue;
      const chunk = data.subarray(offset, offset + row.chunk_bytes);
      await request(path + '/chunks/' + index, {
        method: 'PUT', body: chunk,
        headers: { 'content-type': 'application/octet-stream', 'x-chunk-sha256': await sha(chunk) },
      }).then(response => response.json());
    }
    return scoped(await post<Version>(path + '/complete'));
  }
  return {
    agents: projectAgents({ project_id, uuid, sha, request, events, get, post, scoped, version }),
    project: () => get<Core['schemas']['Project']>(project),
    /** Reviewed workspace declarations. A declaration never authorizes execution. */
    async workspaceDomains() {
      const { items } = await get<Installations>('/plugins');
      return items.flatMap(({ id, slug, package_id, grant_revision, domain, state, permissions }) => {
        // Managers also see staged packages and declarations approved for skills only.
        // The member projection already excludes ungranted domains and omits permissions.
        if (state !== 'enabled' || !domain || (permissions && !permissions.domain)) return [];
        return [{ id, slug, package_id, grant_revision, domain }];
      });
    },
    catalog: () => get<{ items: Schemas['Binding'][] }>('/run-tools?project_id=' + project_id),
    knowledge: {
      search: (body: Body<'post_projects__projectId_knowledge_search'>) =>
        post<Ok<'post_projects__projectId_knowledge_search'>>(knowledge + '/search', body),
      propose: (body: Body<'post_projects__projectId_knowledge'>) =>
        post<Ok<'post_projects__projectId_knowledge'>>(knowledge, body),
      /** Pass the last version from the current page to read older evidence. */
      async history(id: string, before?: number) {
        if (before !== undefined && (!Number.isInteger(before) || before < 1 || before > 2147483647)) {
          throw new DomainError(400, 'invalid_version');
        }
        return get<Ok<'get_projects__projectId_knowledge__entryId'>>(
          knowledge + '/' + uuid(id) + (before === undefined ? '' : '?before=' + before));
      },
      review: (id: string, body: Body<'post_projects__projectId_knowledge__entryId_review'>) =>
        post<Ok<'post_projects__projectId_knowledge__entryId_review'>>(knowledge + '/' + uuid(id) + '/review', body),
      index: (id: string, body: Body<'post_projects__projectId_knowledge__entryId_index'>) =>
        post<Ok<'post_projects__projectId_knowledge__entryId_index'>>(knowledge + '/' + uuid(id) + '/index', body),
    },
    constraints: {
      list: (history = false) => get<Ok<'get_projects__projectId_constraints'>>(constraints + (history ? '?history=true' : '')),
      propose: (body: Body<'post_projects__projectId_constraints'>) =>
        post<Ok<'post_projects__projectId_constraints'>>(constraints, body),
      review: (id: string, body: Body<'post_projects__projectId_constraints__id_review'>) =>
        post<Ok<'post_projects__projectId_constraints__id_review'>>(constraints + '/' + uuid(id) + '/review', body),
    },
    approvals: {
      list: (query?: operations['get_projects__projectId_run_approvals']['parameters']['query']) =>
        list<Ok<'get_projects__projectId_run_approvals'>>(approvals, query),
      request: (operation: Body<'post_projects__projectId_run_approvals'>) =>
        post<Ok<'post_projects__projectId_run_approvals'>>(approvals, operation),
      /** One explicit review of 2–5 distinct inputs. Each exact operation is approved once. */
      approveBatch: (body: Body<'post_projects__projectId_run_approvals_approve_batch'>) =>
        post<Ok<'post_projects__projectId_run_approvals_approve_batch'>>(approvals + '/approve-batch', body),
      review: (id: string, body: Body<'post_projects__projectId_run_approvals__id_review'>) =>
        post<Ok<'post_projects__projectId_run_approvals__id_review'>>(approvals + '/' + uuid(id) + '/review', body),
    },
    edits: {
      list: () => get<Ok<'get_projects__projectId_external_edits'>>(edits),
      review: (id: string, body: Body<'post_projects__projectId_external_edits__id_review'>) =>
        post<Ok<'post_projects__projectId_external_edits__id_review'>>(edits + '/' + uuid(id) + '/review', body),
    },
    workflows: {
      list: (query?: operations['get_projects__projectId_visual_workflows']['parameters']['query']) =>
        list<Ok<'get_projects__projectId_visual_workflows'>>(diagrams, query),
      create: (body: Body<'post_projects__projectId_visual_workflows'>) =>
        post<Created<'post_projects__projectId_visual_workflows'>>(diagrams, body),
      read: (id: string, version?: number) => get<Ok<'get_projects__projectId_visual_workflows__id'>>(
        diagrams + '/' + uuid(id) + (version === undefined ? '' : '?version=' + version)),
      update: (id: string, body: Body<'put_projects__projectId_visual_workflows__id'>) =>
        put<Ok<'put_projects__projectId_visual_workflows__id'>>(diagrams + '/' + uuid(id), body),
      async start(body: Body<'post_projects__projectId_visual_workflows_runs'>, key: string = crypto.randomUUID()) {
        if (!key.trim()) throw new DomainError(400, 'invalid_idempotency_key');
        return checkWorkflow(await post<Job>(diagrams + '/runs', body, key));
      },
      status: workflow,
      pendingApproval: (job: Job) => pendingApproval(checkWorkflow(job)),
      /** Request a project permit for the actual, already produced inputs. Does not run the node. */
      async requestExecution(review: WorkflowApproval) {
        const { job_id, node, operation_hash, preview } = await currentReview(review);
        if (!preview.execution_approval) throw new DomainError(409, 'workflow_changed');
        return checkWorkflow(await post<Job>('/jobs/' + job_id + '/visual-workflow', {
          action: 'request_approval', node, operation_hash,
        } satisfies Body<'post_jobs__id_visual_workflow'>));
      },
      /** Confirm only the snapshot presented to the user, never the next waiting node. */
      async approve(review: WorkflowApproval) {
        const { job_id, node, operation_hash, preview } = await currentReview(review);
        const permit = preview.execution_approval;
        if (permit && !permit.request_id) throw new DomainError(403, 'approval_required');
        return checkWorkflow(await post<Job>('/jobs/' + job_id + '/visual-workflow', {
          action: 'approve', node, operation_hash, ...(permit && { approval_id: permit.request_id! }),
        } satisfies Body<'post_jobs__id_visual_workflow'>));
      },
      async steps(id: string) {
        await workflow(id);
        return get<Steps>('/jobs/' + id + '/steps');
      },
      async *subscribe(id: string, cursor = '', signal?: AbortSignal) {
        await workflow(id);
        yield* watch<Job>('/jobs/' + id, 'job', checkWorkflow, cursor, signal);
      },
      async control(id: string, body: Body<'post_jobs__id_visual_workflow'>) {
        await workflow(id);
        return checkWorkflow(await post<Job>('/jobs/' + id + '/visual-workflow', body));
      },
      async cancel(id: string) {
        await workflow(id);
        return checkWorkflow(await post<Job>('/jobs/' + id + '/cancel'));
      },
    },
    memory: {
      list: (query?: operations['get_projects__projectId_workflow_memory']['parameters']['query']) =>
        list<Ok<'get_projects__projectId_workflow_memory'>>(methods, query),
      propose: (body: Body<'post_projects__projectId_workflow_memory'>) =>
        post<Created<'post_projects__projectId_workflow_memory'>>(methods, body),
      change: (id: string, body: Body<'put_projects__projectId_workflow_memory__id'>) =>
        put<Ok<'put_projects__projectId_workflow_memory__id'>>(methods + '/' + uuid(id), body),
      template: (id: string, body: Body<'post_projects__projectId_workflow_memory__id_template'>) =>
        post<Created<'post_projects__projectId_workflow_memory__id_template'>>(methods + '/' + uuid(id) + '/template', body),
    },
    provenance: (id: string, scope?: 'inputs') => get<Ok<'get_projects__projectId_provenance__id'>>(
      project + '/provenance/' + uuid(id) + (scope === 'inputs' ? '?scope=inputs' : '')),
    artifacts: () => get<{ items: Schemas['Artifact'][] }>(project + '/artifacts'),
    /** Resolve the current published version, independently of the recent-artifact list. */
    async head(artifactId: string) {
      const id = uuid(artifactId);
      const row = scoped(await get<Version>('/artifacts/' + id));
      if (row.artifact_id !== id || !row.sealed_at) throw new DomainError(409, 'version_mismatch');
      return row;
    },
    version, task, save,
    async handoff(version?: number) {
      if (version !== undefined && (!Number.isInteger(version) || version < 1 || version > 2147483647)) {
        throw new DomainError(400, 'invalid_version');
      }
      const row = scoped(await get<Handoff>(project + '/handoff' + (version ? '?version=' + version : '')));
      if (version && row.version !== version) throw new DomainError(409, 'version_mismatch');
      return row;
    },
    async saveHandoff({ version, decisions, todos, selected, suggestions }: HandoffEdit) {
      const response = await request(project + '/handoff', {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version, decisions, todos, selected, suggestions }),
      });
      return scoped<Handoff>(await response.json());
    },
    /** One evidence-grounded question using the authorized project sources. */
    ask(question: string, {
      provider_id, document_ids, include_archived, retrieval_mode = 'fulltext', embedding_provider_id, memory,
    }: Pick<Question, 'provider_id' | 'document_ids' | 'include_archived' | 'retrieval_mode' | 'embedding_provider_id' | 'memory'> = {}) {
      return post<Core['schemas']['Conversation']>('/conversations', {
        project_id, question, provider_id, document_ids, include_archived, retrieval_mode, embedding_provider_id, memory,
      });
    },
    /** Pin an exact document revision. Never fall back to the current revision. */
    async research({
      document_id, revision_id, provider_id, question, plugins, budget, knowledge: selection, expected_provider_revision_id,
    }: ResearchInput, key: string = crypto.randomUUID()) {
      if (!key.trim()) throw new DomainError(400, 'invalid_idempotency_key');
      return checkResearch(await post<Job>('/jobs', {
        kind: 'research_task', project_id, document_id: uuid(document_id), revision_id: uuid(revision_id),
        provider_id, payload: {
          question, plugins, budget, expected_provider_revision_id,
          knowledge: selection?.map(({ entry_id, version, content_hash }) => ({ entry_id, version, content_hash })),
        },
      }, key));
    },
    researchTask,
    async researchSteps(id: string) {
      await researchTask(id);
      return get<Steps>('/jobs/' + id + '/steps');
    },
    async *watchResearch(id: string, cursor = '', signal?: AbortSignal) {
      await researchTask(id);
      yield* watch<Job>('/jobs/' + id, 'job', checkResearch, cursor, signal);
    },
    async cancelResearch(id: string) {
      await researchTask(id);
      return checkResearch(await post<Job>('/jobs/' + id + '/cancel'));
    },
    newThread: async (title: string) => scoped(await post<Thread>('/threads', { project_id, title })),
    thread,
    async sendMessage(id: string, {
      question, query_mode, provider_id, embedding_provider_id, document_ids, retrieval_mode, memory,
    }: TurnInput, key: string = crypto.randomUUID()) {
      if (!key.trim() || key.trim().length > 200) throw new DomainError(400, 'invalid_idempotency_key');
      await thread(id, 1);
      return post<TurnResult>('/threads/' + id + '/messages', {
        question, query_mode, provider_id, embedding_provider_id, document_ids, retrieval_mode, memory,
      }, key);
    },
    async compactThread(id: string, { memory }: Body<'post_threads__id_compact'> = {}, key: string = crypto.randomUUID()) {
      if (!key.trim() || key.trim().length > 200) throw new DomainError(400, 'invalid_idempotency_key');
      await thread(id, 1);
      return post<TurnResult>('/threads/' + uuid(id) + '/compact', { memory }, key);
    },
    async cancelMessage(id: string, message: string) {
      await thread(id, 1);
      return post<TurnResult>('/threads/' + id + '/messages/' + uuid(message) + '/cancel');
    },
    resume: async (thread_id: string) => scoped(await get<Handoff>('/threads/' + uuid(thread_id) + '/handoff')),
    // expected_version_id already supplies the parent. Preserve the data
    // and chart pins when the user changes the prose in a derived note.
    commit: (base: Version, content: string | Uint8Array, key?: string) =>
      save({ base: scoped(base), kind: base.kind, input_version_ids: base.input_version_ids }, content, key),
    async download(id: string) {
      await version(id);
      return (await request('/artifact-versions/' + uuid(id) + '/content')).arrayBuffer();
    },
    async run(binding: Schemas['Binding'], input: Target & { approval_id?: string }, key: string = crypto.randomUUID()) {
      const { tool, version, environment } = binding;
      return scoped(await post<Run>('/runs', {
        ...target(input), tool, version, environment,
        ...(input.approval_id !== undefined && { approval_id: uuid(input.approval_id) }),
      }, key));
    },
    async cancel(id: string): Promise<RunCancellation> {
      const run = await task(id);
      const job = await post<Job>('/jobs/' + run.id + '/cancel');
      // The job endpoint also handles workflows and reading jobs. Only expose a matching run receipt.
      if (job?.kind !== 'external_run' || job.id !== run.id || job.project_id !== project_id) {
        throw new DomainError(409, 'run_receipt_mismatch');
      }
      return { ...job, kind: job.kind, project_id: job.project_id };
    },
    async *subscribe(id: string, cursor = '', signal?: AbortSignal) {
      const run = await task(id);
      yield* watch<Run>('/runs/' + run.id, 'run', item => runReceipt(run.id, item), cursor, signal);
    },
  };
}
