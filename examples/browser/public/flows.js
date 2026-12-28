// Replace this browser bundle import with '@ferae/client' when using a bundler.
import { protocol } from './sdk/browser.js';

export const csv = 'day,reading\n1,2\n2,4\n';

export function check(value, code) {
  if (!value) throw Object.assign(new Error(code), { code });
  return value;
}

export async function documents(client, project_id, signal, offset = 0) {
  const { data } = await client.api.GET('/api/v1/documents', {
    params: { query: { project_id, status: 'active', limit: 20, offset } }, signal,
  });
  return data;
}

// Always carry the revision that the user actually opened.
export async function openSource(client, { id, revision_id }, offset, signal) {
  const path = { id }, query = { revision_id };
  const [blocks, position, notes] = await Promise.all([
    client.api.GET('/api/v1/documents/{id}/blocks', {
      params: { path, query: { ...query, offset, limit: 20 } }, signal,
    }),
    client.api.GET('/api/v1/documents/{id}/position', { params: { path }, signal }),
    client.api.GET('/api/v1/documents/{id}/annotations', { params: { path, query }, signal }),
  ]);
  check(blocks.data.revision_id === revision_id, 'revision_changed');
  return { blocks: blocks.data, position: position.data, notes: notes.data.items };
}

export async function originalFile(client, { id, revision_id }, signal) {
  const address = '/api/v1/documents/' + encodeURIComponent(id) +
    '/file?' + new URLSearchParams({ revision_id });
  return (await client.request(address, { signal })).blob();
}

function locationOf(source, block) {
  check(block?.document_id === source.id && block.revision_id === source.revision_id, 'revision_changed');
  return { ...block.locator, source_block_id: block.id };
}

export async function setPosition(client, source, block, previous, progress, operation_id, signal) {
  check(Number.isFinite(progress) && progress >= 0 && progress <= 1, 'invalid_progress');
  check(!previous?.conflicts?.length, 'position_conflict');
  const { data } = await client.api.PUT('/api/v1/documents/{id}/position', {
    params: { path: { id: source.id } }, signal,
    body: { revision_id: source.revision_id, locator: locationOf(source, block),
      progress, version: previous?.version ?? 0, operation_id },
  });
  return data;
}

export async function annotate(client, source, block, kind, note, key, signal) {
  const { data } = await client.api.POST('/api/v1/documents/{id}/annotations', {
    params: { path: { id: source.id } }, headers: { 'Idempotency-Key': key }, signal,
    body: { kind, note, quote: block.text.slice(0, 300), revision_id: source.revision_id,
      locator: locationOf(source, block) },
  });
  return data;
}

export async function find(client, source, query, signal) {
  const json = async (path, init) => (await client.request('/api/v1' + path, init)).json();
  const result = await protocol.searchDocument(source.id, {
    query, searchMode: 'fulltext', queryMode: 'keywords',
  }, signal, json);
  return result.items.map(hit => ({ ...hit, locator: protocol.hitLocator(hit) }));
}

// Hashes are checked locally, and the received byte counter comes from the server.
// Aborting while transferring pauses the upload. Aborting a later job wait only
// stops local observation. Reuse the same upload key to resume a paused transfer.
export async function finishUpload(client, key, signal, onJob) {
  const saved = await client.uploads.waitForResult(key, signal);
  if (saved.job_id) {
    onJob({ id: saved.job_id, status: '正在读取状态' });
    const job = await client.waitForJob(saved.job_id, { signal });
    onJob(job);
    check(job.status === 'succeeded', 'parse_' + job.status);
  }
  return saved;
}

export async function prepareCsv(project, key) {
  const { tools } = await project.agents.options();
  for (const tool of ['csv.stats', 'research.report']) {
    check(tools.some(t => t.tool === tool && !t.installation_id), 'tool_unavailable');
  }
  return project.save({ kind: 'csv' }, csv, key);
}

export function startAgent(project, input, key) {
  return project.agents.start({
    goal: '分析每天的测量值并生成简报',
    tasks: [
      { key: 'stats', goal: '统计 CSV 各列', kind: 'tool', tool: 'csv.stats',
        input_version_ids: [input.id] },
      { key: 'report', goal: '生成带来源的报告', kind: 'tool', tool: 'research.report',
        depends_on: ['stats'], share_from: ['stats'], approval: true },
    ],
  }, key);
}

export async function observeAgent(project, id, signal, onSnapshot) {
  const needsAction = group => group.status !== 'running' ||
    group.tasks.some(task => task.status === 'waiting_approval');
  const current = await project.agents.show(id);
  onSnapshot(current);
  if (needsAction(current)) return current;
  // String cursors remain exact even beyond the JS safe integer range.
  for await (const event of project.agents.watch(id, current.event_cursor, signal)) {
    if (!['group', 'waiting_approval', 'plan_review'].includes(event.kind)) continue;
    const fresh = await project.agents.show(id);
    onSnapshot(fresh);
    if (needsAction(fresh)) return fresh;
  }
  return project.agents.show(id);
}

// A pasted group ID may refer to a different plan. Only enable approval for
// the built-in report operation demonstrated here, never a plugin or model.
export function pendingReport(group) {
  if (group?.tasks.length !== 2 || group.tasks.some(t => t.kind !== 'tool' || t.installation_id)) return;
  const stats = group.tasks.find(t => t.key === 'stats' && t.tool === 'csv.stats');
  const task = group.tasks.find(t => t.key === 'report' && t.tool === 'research.report');
  if (stats?.status === 'succeeded' && task?.status === 'waiting_approval' &&
      task.depends_on?.join() === 'stats' && task.share_from?.join() === 'stats') return task;
}

export function approveReport(project, reviewed) {
  const task = check(pendingReport(reviewed), 'review_changed');
  return project.agents.act(reviewed.id, {
    action: 'approve', task_key: task.key, revision: reviewed.revision,
  });
}

export function publication(project) {
  return project.workflows.create({
    name: '复核与发布简报',
    visual: {
      concurrency: 1,
      nodes: [
        { id: 'n1', x: 0, y: 0, op: { kind: 'handoff', source: 'group' } },
        { id: 'n2', x: 240, y: 0, op: { kind: 'report' } },
        { id: 'n3', x: 480, y: 0, op: { kind: 'publish' } },
      ],
      edges: [{ source: 'n1', target: 'n2' }, { source: 'n2', target: 'n3' }],
    },
  });
}

export function startPublication(project, template, version_id, key) {
  return project.workflows.start({
    template_id: template.id, version: template.version,
    bindings: [{ node: 'n1', kind: 'handoff', version_id }],
  }, key);
}

export async function observeWorkflow(project, id, signal, onSnapshot) {
  const stop = job => !['queued', 'running'].includes(job.status) ||
    ['waiting_approval', 'paused'].includes(job.progress?.stage);
  const { job } = await project.workflows.status(id);
  onSnapshot(job);
  if (stop(job)) return job;
  for await (const latest of project.workflows.subscribe(id, job.event_cursor, signal)) {
    onSnapshot(latest);
    if (stop(latest)) return latest;
  }
  return (await project.workflows.status(id)).job;
}

export async function artifact(project, versionId) {
  const version = await project.version(versionId);
  check(version.id === versionId && version.sealed_at, 'version_mismatch');
  const bytes = await project.download(version.id);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const actual = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  check(actual === version.sha256, 'download_mismatch');
  return new Blob([bytes], { type: 'application/octet-stream' });
}

// SSE here carries progress and a complete response. Do not retry the POST
// on a disconnect. The server can already have performed a billable request.
export async function ask(client, selection, signal, onStage) {
  const { project_id, document_id, provider_id, question } = selection;
  for await (const event of client.conversation({
    project_id, document_ids: [document_id], provider_id, question, retrieval_mode: 'fulltext',
  }, { signal })) {
    if (event.type === 'progress') onStage(event.data.stage);
    else if (event.type === 'complete') return event.data;
  }
  throw Object.assign(new Error(), { code: 'stream_interrupted' });
}
