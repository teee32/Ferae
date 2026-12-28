// Portable plan validation. No identity, service, token, or file namespace
// is involved. Reading still pins capabilities and budgets after validation.
export const maxTasks = 32;
export const maxDepth = 8;
export const taskKey = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export type EdgeSpec = { key: string; depends_on?: string[]; share_from?: string[] };
type Reject = (code: string, message: string) => never;

/** Longest dependency distance, not traversal count. Preserve declaration
 * order within each layer. Layers give the earliest possible starts. */
export function validateGraph(tasks: EdgeSpec[], reject: Reject) {
  if (!tasks.length || tasks.length > maxTasks) reject('too_many_tasks', '每组需要 1 至 32 个任务');
  const byKey = new Map(tasks.map(t => [t.key, t]));
  if (byKey.size !== tasks.length) reject('duplicate_task', '任务标识不可重复');
  const visiting = new Set<string>();
  const depths = new Map<string, number>();
  function depth(name: string): number {
    const cached = depths.get(name);
    if (cached) return cached;
    if (visiting.has(name)) reject('dependency_cycle', '任务依赖存在环');
    const spec = byKey.get(name);
    if (!spec) return reject('unknown_dependency', '依赖任务不存在');
    const depends = spec.depends_on ?? [], share = spec.share_from ?? [];
    if (!taskKey.test(name) || new Set(depends).size !== depends.length || new Set(share).size !== share.length)
      reject('invalid_agent_request', '任务标识无效或依赖重复');
    if (share.some(parent => !depends.includes(parent))) reject('context_forbidden', '共享结果必须来自指定的上游依赖');
    visiting.add(name);
    const height = 1 + Math.max(0, ...depends.map(depth));
    visiting.delete(name);
    if (height > maxDepth) reject('depth_exceeded', '最多允许 8 层任务依赖');
    depths.set(name, height);
    return height;
  }
  const layers: string[][] = [];
  for (const { key } of tasks) (layers[depth(key) - 1] ??= []).push(key);
  return { layers, depth: layers.length, count: tasks.length };
}
