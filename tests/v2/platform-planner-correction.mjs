import assert from 'node:assert/strict';

const task = (group, key) => group.tasks.find(t => t.key === key);
export function snapshot(view, project, id) {
  return view.evaluate(({ project, id }) => window.ferae.project(project).agents.show(id), { project, id });
}

export async function action(view, group, command) {
  const body = { ...command, revision: group.revision };
  const [wire, updated] = await Promise.all([
    view.waitForRequest(r => r.method() === 'POST' && new URL(r.url()).pathname === '/api/v1/agent-groups/' + group.id + '/actions'),
    view.evaluate(({ project, id, body }) =>
      window.ferae.project(project).agents.act(id, body), { project: group.project_id, id: group.id, body }),
  ]);
  assert.deepEqual(wire.postDataJSON(), body);
  assert.equal(updated.id, group.id);
  assert.ok(updated.revision > group.revision);
  return updated;
}

export async function reviewPaused(view, expected) {
  const group = await snapshot(view, expected.project_id, expected.id);
  assert.equal(group.revision, expected.revision);
  assert.equal(group.status, 'paused');
  assert.equal(group.review_pending, true);
  assert.equal(group.charged.tool_calls, 0);
  assert.equal(group.charged.model_calls, 1);
  for (const role of group.tasks.filter(t => t.kind !== 'plan')) {
    assert.equal(role.attempts, 0);
    assert.equal(role.started_at, null);
    assert.equal(role.result, null);
    const steps = await view.evaluate(({ project, id, run }) =>
      window.ferae.project(project).agents.steps(id, run), { project: group.project_id, id: group.id, run: role.run_id });
    assert.deepEqual(steps.items, []);
  }
  return group;
}

export async function expectStale(view, group, command) {
  const failure = await view.evaluate(async ({ project, id, body }) => {
    try { await window.ferae.project(project).agents.act(id, body); }
    catch (error) { return { status: error.status, code: error.code }; }
  }, { project: group.project_id, id: group.id, body: { ...command, revision: group.revision } });
  assert.deepEqual(failure, { status: 409, code: 'revision_conflict' });
}

// Exercise cancellation and addition under the review fence. The original
// model receipt and run IDs survive every explicitly confirmed correction.
export async function correctPlan({ page, peer, paused }) {
  const planner = task(paused, 'planner');
  assert.equal(planner.plan_format, 'select_roles');
  assert.equal(planner.review_plan, true);
  const cancelledTour = !!task(paused, 'a6');
  const selection = cancelledTour
    ? { selected: ['a2', 'a4', 'a6'], prerequisites: ['a1', 'a3'], omitted: ['a5'] }
    : { selected: ['a4'], prerequisites: ['a1', 'a2', 'a3'], omitted: ['a5', 'a6'] };
  const original = ['a1', 'a2', 'a3', 'a4', ...(cancelledTour ? ['a6'] : [])];
  assert.deepEqual(paused.tasks.map(t => t.key).sort(), [...original, 'planner']);
  async function check(current) {
    for (const view of [page, peer]) {
      const group = await reviewPaused(view, current);
      assert.deepEqual(task(group, 'planner').result.role_selection, selection);
    }
  }
  let current = paused;
  await check(current);
  if (cancelledTour) {
    assert.equal(task(current, 'a6').goal, 'Write a tourist guide');
    assert.equal(task(current, 'a6').status, 'ready');
    current = await action(peer, current, { action: 'cancel', task_key: 'a6' });
    assert.equal(task(current, 'a6').status, 'cancelled');
    await check(current);
  }
  const goal = 'Verify the Qwen report';
  const group = await action(peer, current, { action: 'add', task: {
    key: 'a5', kind: 'summary', goal, depends_on: ['a2', 'a4'], share_from: ['a2', 'a4'], approval: false,
  } });
  await expectStale(page, paused, { action: 'resume' });
  await check(group);
  assert.deepEqual(group.tasks.map(t => t.key).sort(), [...original, 'a5', 'planner'].sort());
  for (const key of original) {
    assert.equal(task(group, key).run_id, task(paused, key).run_id);
    assert.equal(task(group, key).status, key === 'a6' ? 'cancelled' : task(paused, key).status);
  }
  const addedRole = task(group, 'a5');
  assert.equal(addedRole.kind, 'summary');
  assert.equal(addedRole.goal, goal);
  assert.equal(addedRole.status, 'pending');
  assert.ok(!addedRole.provider_id);
  assert.equal(addedRole.provider_revision_id, null);
  assert.deepEqual(addedRole.depends_on, ['a2', 'a4']);
  assert.deepEqual(addedRole.share_from, ['a2', 'a4']);
  return { group, cancelledTour };
}
