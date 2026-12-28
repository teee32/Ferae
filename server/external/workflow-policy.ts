import { authorizeRun, parseRun } from '../constraints/approvals.js';
import { inProject } from '../research/science/evidence.js';
import { isGate, type Graph } from '../research/workflows/visual/definition.js';
import type { Plan } from '../research/workflows/visual/store.js';
import type { User } from '../types.js';
import { denied, lockWorkflow } from './guard.js';

/** Every external executor input must resolve to a version selected when
 * the user issued the grant. A review passes a value through unchanged.
 * A newly computed artifact needs its own grant before it can be an input. */
export function delegatedInputs(visual: Graph) {
  const nodes = new Map(visual.nodes.map((n) => [n.id, n.op.kind]));
  const parents = (id: string) => visual.edges
    .filter((e) => e.target === id && !isGate(nodes.get(id)!, e))
    .map((e) => e.source);
  function source(id: string) {
    const seen = new Set<string>();
    while (nodes.get(id) === 'approval') {
      const prior = parents(id);
      if (prior.length !== 1 || seen.has(id)) throw denied();
      seen.add(id);
      id = prior[0];
    }
    if (nodes.get(id) !== 'version') throw denied();
    return id;
  }
  const inputs = new Map<string, string[]>();
  for (const n of visual.nodes) {
    if (n.op.kind === 'executor') inputs.set(n.id, parents(n.id).map(source));
  }
  return inputs;
}

type Gates = Graph['edges'];

// Opposite arms of the same condition cannot both dispatch. Permit sharing
// one use only when this is true for every pair in that slot. Be conservative
// for unrelated conditions. Actual child admission still decrements atomically.
function countUse(slots: Gates[][], gates: Gates) {
  const slot = slots.find(group => group.every(previous =>
    previous.some(a => gates.some(b => a.source === b.source && a.when !== b.when))));
  if (slot) slot.push(gates);
  else slots.push([gates]);
  return slots.length;
}

/** Detect impossible plans before the first side effect. This check reserves
 * nothing. Only real child admission consumes a use, under the same locks. */
export async function checkDelegatedPlan(user: User, project: string, clientId: string, plan: Plan) {
  const inputs = delegatedInputs(plan.visual);
  if (!inputs.size) return;
  const bindings = new Map(plan.bindings.map((b) => [b.node, b]));
  await inProject(user, project, true, async ({ client }) => {
    await lockWorkflow(client, clientId, user.id, project, plan);
    const counts = new Map<string, Gates[][]>();
    for (const [id, sources] of inputs) {
      const binding = bindings.get(id);
      if (binding?.kind !== 'executor') throw denied();
      const input_version_ids = sources.map((key) => {
        const v = bindings.get(key);
        if (v?.kind !== 'version') throw denied();
        return v.version_id;
      });
      const input = parseRun({ ...binding, project_id: project, kind: binding.output_kind, input_version_ids });
      const approval_id = binding.approval_id?.toLowerCase();
      let previewUses = 1;
      if (approval_id) {
        const slots = counts.get(approval_id) ?? [];
        previewUses = countUse(slots, plan.visual.edges.filter(e => e.target === id && !!e.when));
        counts.set(approval_id, slots);
      }
      await authorizeRun(client, user.id, input, { approval_id, external_client_id: clientId }, { previewUses });
    }
  });
}
