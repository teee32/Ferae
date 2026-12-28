import type { operations } from '../../generated-api.js';

export type Graph = operations['get_projects__projectId_provenance__id']['responses'][200]['content']['application/json'];
export type Version = Graph['nodes'][number];
export type Step = Version & { run: NonNullable<Version['run']> };

const separateReview = new Map([
  ['upload', '路径包含手动保存的版本，请先由用户核对并更新该版本'],
  ['agent', '路径包含协作组产物，请由有权访问该组的成员核对输入并重新执行'],
  ['workflow', '路径包含工作流报告，请由报告作者在原工作流中核对输入并重新发布'],
  ['client_edit', '路径包含已接受的客户端修改，请先核对编辑前版本并重新审阅修改'],
  ['client_upload', '路径包含客户端上传的文件，请先核对并更新该文件'],
]);

/** Actual dependencies, not edit history. Preserve input order and multiplicity
 * on the original records but visit each version only once, inputs first. */
export function inputsOf(graph: Graph, target: string): Version[] {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const visited = new Map<string, Version>();
  const active = new Set<string>();
  function visit(id: string) {
    if (visited.has(id)) return;
    const node = nodes.get(id);
    if (!node || active.has(id)) throw new Error('缺少可信的来源记录');
    active.add(id);
    for (const input of node.input_version_ids) visit(input);
    visited.set(id, node);
    active.delete(id);
  }
  visit(target);
  return [...visited.values()];
}

/** A changed parameter file invalidates only the steps between it and the
 * selected output. A manual intermediate file requires another human edit.
 * No substitutions means replay just the selected step, on its exact inputs. */
export function planReplay(graph: Graph, target: string, selected: ReadonlySet<string>) {
  const changes = new Map<string, string>();
  const steps: Step[] = [];
  const changed = new Set<string>();
  for (const node of inputsOf(graph, target)) {
    const dependsOnChange = node.input_version_ids.some(id => changed.has(id));
    if (selected.has(node.id)) {
      if (node.id === target || node.id === node.head_id || dependsOnChange) {
        throw new Error('请选择独立的旧输入，不能同时替换其下游结果');
      }
      changes.set(node.id, node.head_id);
    } else if (dependsOnChange || node.id === target) {
      const review = separateReview.get(node.origin);
      if (review) throw new Error(review);
      if (!node.run) throw new Error('缺少运行记录，请手动核对并更新该版本');
      steps.push({ ...node, run: node.run });
    } else continue;
    changed.add(node.id);
  }
  if (changes.size !== selected.size) throw new Error('替换版本不属于所选结果的输入');
  return { changes, steps };
}

/** Portable metadata only. No private job payloads, credentials or signed
 * download URLs. The vr: list retains positional arguments in JSON-LD. */
export function manifest(graph: Graph, target = graph.version_id) {
  const nodes = inputsOf(graph, target);
  const ref = (id: string) => ({ '@id': 'urn:uuid:' + id });
  const entities: object[] = [{
    '@type': 'Dataset', '@id': '#provenance', 'vr:manifestVersion': 1,
    'vr:project': ref(graph.project_id), about: ref(target), hasPart: nodes.map(node => ref(node.id)),
    'vr:byteIdenticalReplayGuaranteed': false,
  }];
  for (const node of nodes) {
    const { run } = node;
    entities.push({
      '@type': 'MediaObject', ...ref(node.id), name: node.kind, sha256: node.sha256,
      contentSize: node.byte_size + ' bytes', dateCreated: node.sealed_at, creator: ref(node.author_id),
      'vr:artifact': ref(node.artifact_id), 'vr:origin': node.origin, 'vr:headAtInspection': ref(node.head_id),
      ...(node.parent_id ? { 'vr:parentVersion': ref(node.parent_id) } : {}),
      'vr:inputs': { '@list': node.input_version_ids.map(ref) },
      'vr:staleInputs': node.stale_input_ids.map(ref),
      'vr:checks': node.checks.map(c => ({ 'vr:constraint': ref(c.constraint_id), 'vr:revision': c.revision,
        ...(c.source_version_id && { 'vr:checkedVersion': ref(c.source_version_id) }) })),
    });
    if (node.origin === 'executor' && run) entities.push({
      '@type': 'CreateAction', ...ref(run.id), agent: ref(node.author_id),
      object: node.input_version_ids.map(ref), result: ref(node.id), endTime: node.sealed_at,
      'vr:submittedAt': run.submitted_at, 'vr:executionMs': run.execution_ms,
      instrument: { '@type': 'SoftwareApplication', name: run.tool, softwareVersion: run.version,
        'vr:environment': run.environment },
    });
  }
  return { '@context': { '@vocab': 'https://schema.org/', vr: 'urn:vibe-reading:' }, '@graph': entities };
}
