import { randomUUID } from 'node:crypto';
import { db } from '../db.js';
import { getProject, visibleDocumentIds } from '../access.js';
import { HttpError } from '../errors.js';
import { callModel, resolveProvider } from '../credentials/runtime.js';
import type { User } from '../types.js';
import { citedEvidence, EVIDENCE_SYSTEM, evidencePrompt, parseModelJson, suggestionSchema } from './model-output.js';
import { digest, normalizeSearch } from './text.js';
import type { Evidence, ResearchJob, SourceBlock, WorkerContext } from './types.js';

interface GraphNode { id: string; type: 'project' | 'document' | 'concept' | 'note'; label: string; project_id?: string; document_id?: string }
interface GraphEdge { id: string; source: string; target: string; type: string; label: string; evidence: Evidence[] }
interface ProjectRow { id: string; parent_id: string | null; title: string; goal: string; status: string }
interface ConceptArtifact { document_id: string; result: { concepts?: { name: string; definition: string; source_block_ids: string[] }[]; evidence?: Evidence[] } }

function crossProjectConcepts(artifacts: ConceptArtifact[], links: { project_id: string; document_id: string }[]): GraphEdge[] {
  const concepts = new Map<string, Map<string, Evidence[]>>();
  for (const artifact of artifacts) for (const concept of artifact.result.concepts ?? []) {
    const name = normalizeSearch(concept.name);
    const evidence = (artifact.result.evidence ?? []).filter((entry) => concept.source_block_ids.includes(entry.source_block_id));
    if (!evidence.length) continue;
    const projects = concepts.get(name) ?? new Map<string, Evidence[]>();
    for (const link of links.filter((candidate) => candidate.document_id === artifact.document_id)) projects.set(link.project_id, [...(projects.get(link.project_id) ?? []), ...evidence]);
    concepts.set(name, projects);
  }
  const pairs = new Map<string, GraphEdge>();
  for (const [name, projects] of concepts) {
    const ids = [...projects.keys()].sort();
    for (let left = 0; left < ids.length; left += 1) for (let right = left + 1; right < ids.length; right += 1) {
      const a = ids[left]!; const b = ids[right]!; const id = `concept-pair:${a}:${b}`;
      const edge = pairs.get(id) ?? { id, source: `project:${a}`, target: `project:${b}`, type: 'shared_concept', label: '同名概念：', evidence: [] };
      edge.label += `${edge.evidence.length ? '、' : ''}${name}`;
      edge.evidence = [...new Map([...edge.evidence, ...(projects.get(a) ?? []), ...(projects.get(b) ?? [])].map((entry) => [entry.source_block_id, entry])).values()];
      pairs.set(id, edge);
    }
  }
  return [...pairs.values()];
}

async function projectsFor(user: User, includeArchived: boolean): Promise<ProjectRow[]> {
  const rows = (await db.query<ProjectRow>(`WITH RECURSIVE archived AS (
    SELECT id FROM projects WHERE workspace_id=$1 AND status='archived'
    UNION SELECT p.id FROM projects p JOIN archived a ON p.parent_id=a.id
    ) SELECT id,parent_id,title,goal,status FROM projects WHERE workspace_id=$1 AND ($2 OR id NOT IN(SELECT id FROM archived)) ORDER BY title`, [user.workspace_id, includeArchived])).rows;
  const result: ProjectRow[] = [];
  for (const project of rows) {
    if (!includeArchived && project.status === 'archived') continue;
    try { await getProject(user, project.id); result.push(project); }
    catch (error) { if (!(error instanceof HttpError) || ![403, 404].includes(error.statusCode)) throw error; }
  }
  return result;
}

/** Build graphs from explicit project/document links and cited analysis concepts. */
export async function buildGraph(user: User, projectId?: string, includeArchived = false): Promise<{ nodes: GraphNode[]; edges: GraphEdge[] }> {
  if (projectId) await getProject(user, projectId);
  const ids = await visibleDocumentIds(user, projectId, includeArchived);
  const projects = await projectsFor(user, includeArchived);
  const descendants = new Set(projectId ? [projectId] : projects.map((project) => project.id));
  if (projectId) {
    let size = 0;
    while (size !== descendants.size) {
      size = descendants.size;
      for (const project of projects) if (project.parent_id && descendants.has(project.parent_id)) descendants.add(project.id);
    }
  }
  const selected = projects.filter((project) => descendants.has(project.id));
  const nodes: GraphNode[] = selected.map((project) => ({ id: `project:${project.id}`, type: 'project', label: project.title, project_id: project.id }));
  const edges: GraphEdge[] = [];
  const selectedIds = new Set(selected.map((project) => project.id));
  for (const project of selected) if (project.parent_id && selectedIds.has(project.parent_id)) edges.push({ id: `parent:${project.id}`, source: `project:${project.parent_id}`, target: `project:${project.id}`, type: 'subproject', label: '子课题', evidence: [] });
  if (projectId) {
    const notes = (await db.query<{ id: string; project_id: string; title: string }>('SELECT id,project_id,title FROM project_notes WHERE project_id=ANY($1::uuid[]) ORDER BY updated_at DESC', [[...selectedIds]])).rows;
    nodes.push(...notes.map((note): GraphNode => ({ id: `note:${note.id}`, type: 'note', label: note.title, project_id: note.project_id })));
    edges.push(...notes.map((note): GraphEdge => ({ id: `note-link:${note.id}`, source: `project:${note.project_id}`, target: `note:${note.id}`, type: 'project_note', label: '研究笔记', evidence: [] })));
  }
  if (!ids.length) return { nodes, edges };
  const documents = (await db.query<{ id: string; title: string }>('SELECT id,title FROM documents WHERE id=ANY($1::uuid[]) ORDER BY title', [ids])).rows;
  const links = (await db.query<{ project_id: string; document_id: string }>('SELECT project_id,document_id FROM project_documents WHERE document_id=ANY($1::uuid[])', [ids])).rows.filter((link) => selectedIds.has(link.project_id));
  const artifacts = (await db.query<ConceptArtifact>(`SELECT DISTINCT ON(a.document_id) a.document_id,a.result FROM analysis_artifacts a
    JOIN documents d ON d.id=a.document_id AND d.current_revision_id=a.revision_id
    JOIN document_indexes i ON i.revision_id=a.revision_id AND i.fingerprint=a.source_fingerprint
    WHERE a.visibility='document' AND a.kind='concepts' AND a.document_id=ANY($1::uuid[]) ORDER BY a.document_id,a.created_at DESC`, [ids])).rows;
  if (!projectId) {
    const shared = new Map<string, string[]>();
    for (const link of links) shared.set(link.document_id, [...(shared.get(link.document_id) ?? []), link.project_id]);
    for (const [documentId, linked] of shared) for (let left = 0; left < linked.length; left += 1) for (let right = left + 1; right < linked.length; right += 1) {
      const a = linked[left]; const b = linked[right];
      if (a && b) edges.push({ id: `shared:${a}:${b}:${documentId}`, source: `project:${a}`, target: `project:${b}`, type: 'shared_document', label: `共同资料：${documents.find((doc) => doc.id === documentId)?.title ?? ''}`, evidence: [] });
    }
    edges.push(...crossProjectConcepts(artifacts, links));
    return { nodes, edges };
  }
  nodes.push(...documents.map((document): GraphNode => ({ id: `document:${document.id}`, type: 'document', label: document.title, document_id: document.id })));
  edges.push(...links.map((link): GraphEdge => ({ id: `reference:${link.project_id}:${link.document_id}`, source: `project:${link.project_id}`, target: `document:${link.document_id}`, type: 'reference', label: '引用资料', evidence: [] })));
  const concepts = new Set<string>();
  for (const artifact of artifacts) for (const concept of artifact.result.concepts ?? []) {
    const key = `concept:${digest(normalizeSearch(concept.name)).slice(0, 24)}`;
    if (!concepts.has(key)) { concepts.add(key); nodes.push({ id: key, type: 'concept', label: concept.name }); }
    const evidence = (artifact.result.evidence ?? []).filter((entry) => concept.source_block_ids.includes(entry.source_block_id));
    if (evidence.length) {
      const id = `${key}:${artifact.document_id}`;
      const existing = edges.find((edge) => edge.id === id);
      if (existing) existing.evidence = [...new Map([...existing.evidence, ...evidence].map((entry) => [entry.source_block_id, entry])).values()];
      else edges.push({ id, source: `document:${artifact.document_id}`, target: key, type: 'concept_evidence', label: concept.definition, evidence });
    }
  }
  return { nodes, edges };
}

/** Generate actions only from visible source evidence, never fabricated activity. */
export async function runSuggestions(user: User, job: ResearchJob, context: WorkerContext): Promise<unknown> {
  if (!job.project_id) throw new HttpError(400, 'project_required', '研究建议需要项目范围');
  if (!job.provider_revision_id) throw new HttpError(409, 'provider_configuration_required', '任务尚未绑定分析模型版本，请配置后重试');
  await getProject(user, job.project_id);
  const project = (await db.query<ProjectRow>('SELECT id,title,goal,status,parent_id FROM projects WHERE id=$1', [job.project_id])).rows[0];
  const ids = await visibleDocumentIds(user, job.project_id, false);
  const blocks = (await db.query<SourceBlock>(`SELECT b.* FROM source_blocks b JOIN documents d ON d.id=b.document_id AND d.current_revision_id=b.revision_id
    WHERE b.document_id=ANY($1::uuid[]) ORDER BY b.ordinal,d.updated_at DESC LIMIT 24`, [ids])).rows;
  if (!blocks.length) throw new HttpError(409, 'insufficient_evidence', '项目需要已解析的文献才能生成有依据的建议');
  const provider = await resolveProvider(user.id, { ...(job.provider_id ? { provider_id: job.provider_id } : {}), ...(job.provider_revision_id ? { revision_id: job.provider_revision_id } : {}), project_id: job.project_id, purpose: 'chat', job_id: job.id });
  const response = await callModel(provider, { messages: [{ role: 'system', content: EVIDENCE_SYSTEM }, { role: 'user', content: `项目：${project?.title ?? ''}\n目标：${project?.goal ?? ''}\n给出3–5个下一步阅读/检索/比较建议；不能虚构已完成研究或掌握程度。返回 {"suggestions":[{"title":"建议","reason":"证据及理由","source_block_ids":["ID"],"action":{"type":"read|search|compare","document_id":"若read则提供原文所属资料ID","query":"若search/compare则提供检索词"}}]}。证据：${evidencePrompt(blocks)}` }], signal: context.signal });
  const result = parseModelJson(response.text, suggestionSchema);
  await context.assertActive();
  const visibleNow = new Set(await visibleDocumentIds(user, job.project_id, false));
  const items = [];
  for (const item of result.suggestions) {
    const evidence = citedEvidence(item, blocks);
    if (evidence.some((entry) => !visibleNow.has(entry.document_id))) throw new HttpError(403, 'scope_changed', '研究范围权限已变化');
    if (item.action.type === 'read' && (!item.action.document_id || !evidence.some((entry) => entry.document_id === item.action.document_id))) throw new HttpError(502, 'invalid_suggestion', '阅读建议未关联实际引用的资料');
    if (item.action.type !== 'read' && !item.action.query) throw new HttpError(502, 'invalid_suggestion', '检索建议缺少可执行的检索词');
    items.push({ id: randomUUID(), ...item, evidence, action: { ...item.action, project_id: job.project_id } });
  }
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const lease = await client.query("SELECT id FROM research_jobs WHERE id=$1 AND lease_owner=$2 AND status='running' AND cancel_requested=false FOR UPDATE", [job.id, job.lease_owner]);
    if (!lease.rowCount) throw new HttpError(409, 'job_cancelled', '任务已取消或租约已失效');
    await client.query('DELETE FROM research_suggestions WHERE job_id=$1', [job.id]);
    for (const item of items) await client.query(`INSERT INTO research_suggestions(id,user_id,project_id,job_id,title,reason,action,evidence)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [item.id, user.id, job.project_id, job.id, item.title, item.reason, JSON.stringify(item.action), JSON.stringify(item.evidence)]);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
  return { items };
}

/** Hide dismissed, stale, or no-longer-visible recommendations. */
export async function listSuggestions(user: User, projectId: string): Promise<unknown[]> {
  await getProject(user, projectId);
  const ids = await visibleDocumentIds(user, projectId, false);
  const rows = (await db.query<{ evidence: Evidence[]; [key: string]: unknown }>('SELECT id,title,reason,action,evidence,created_at FROM research_suggestions WHERE user_id=$1 AND project_id=$2 AND dismissed_at IS NULL ORDER BY created_at DESC LIMIT 50', [user.id, projectId])).rows;
  const blocks = new Set((await db.query<{ id: string }>(`SELECT b.id FROM source_blocks b JOIN documents d ON d.id=b.document_id AND d.current_revision_id=b.revision_id WHERE b.document_id=ANY($1::uuid[])`, [ids])).rows.map((block) => block.id));
  return rows.filter((row) => row.evidence.every((entry) => blocks.has(entry.source_block_id)));
}
