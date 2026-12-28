import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { availableTo, checkBindings } from '../../server/runs/bindings.ts';
import { capabilityProject } from '../contracts/capability-project.mjs';

const target = { tool: 'review', version: '1', environment: 'team-review' };
test('a worker label may be shared only by disjoint personal bindings', () => {
  const user_id = randomUUID();
  const project_id = randomUUID();
  const personal = { ...target, binding: { user_id, project_id }, enabled() { assert.fail('wrong connection'); } };
  const another = { ...personal, binding: { user_id, project_id: randomUUID() } };
  checkBindings([personal, another]);
  checkBindings([another, personal]);
  assert.equal(availableTo(personal, user_id), false);
  assert.equal(availableTo(personal, user_id, another.binding.project_id), false);
  for (const collision of [target, personal, { ...personal, binding: { user_id, project_id: project_id.toUpperCase() } }]) {
    assert.throws(() => checkBindings([personal, collision]), /Duplicate executor binding/);
    assert.throws(() => checkBindings([collision, personal]), /Duplicate executor binding/);
  }
  assert.throws(() => checkBindings([target, target]), /Duplicate executor binding/);
  assert.throws(() => checkBindings([{ ...target, binding: { project_id } }]), { code: 'INVALID_ID' });
});

test('the same tool on three personal connections dispatches and cancels only in its original scope', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const other = randomUUID();
  const received = [], cancelled = [];
  function connection(user, project_id) {
    const binding = { user_id: user.id, project_id };
    return {
      ...target, binding, enabled: () => true, idempotent: true,
      async submit(request) {
        received.push([binding, request.run_id]);
        return { status: 'running', external_id: request.run_id };
      },
      async lookup() { return { status: 'running' }; },
      async cancel(request) { cancelled.push([binding, request.run_id]); },
    };
  }
  const { owner, editor, project, workspace, db, save, api } = await capabilityProject(t, ({ owner, editor, project }) => ({
    executors: [connection(owner, other), connection(editor, project), connection(owner, project)],
  }));
  await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Another')",
    [other, workspace, owner.id]);
  await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [other, editor.id]);
  const first = await save(owner, 'source', 'one');
  const second = await save(owner, 'source', 'two', { project_id: other });
  const catalog = async (actor, id) => (await api(actor, '/run-tools' + (id ? '?project_id=' + id : ''))).items;
  assert.deepEqual(await catalog(owner), []);
  assert.deepEqual(await catalog(editor, other), []);
  const submit = (actor, project_id, version, code = 202) => api(actor, '/runs', {
    ...target, project_id, kind: 'report', input_version_ids: [version.id],
  }, code, { 'idempotency-key': randomUUID() });
  await submit(editor, other, second, 409);
  const wanted = [];
  for (const [user, project_id, file] of [[owner, project, first], [editor, project, first], [owner, other, second]]) {
    assert.deepEqual(await catalog(user, project_id), [target]);
    const run = await submit(user, project_id, file);
    wanted.push([{ user_id: user.id, project_id }, run.id]);
  }
  async function check(entries) {
    const signal = AbortSignal.timeout(15_000);
    while (entries.length < wanted.length) await delay(30, undefined, { signal });
    assert.deepEqual(new Map(entries.map(([scope, run]) => [run, scope])), new Map(wanted.map(([scope, run]) => [run, scope])));
    assert.equal(entries.length, wanted.length);
  }
  await check(received);
  for (const [binding, run] of wanted) {
    const user = binding.user_id === owner.id ? owner : editor;
    assert.equal((await api(user, '/jobs/' + run + '/cancel', {})).status, 'cancelled');
  }
  await check(cancelled);
});
