import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import type { AgentAction, AgentEvent, AgentGroup, AgentHost, TaskSpec } from '../../server/platform/orchestration/types.js';
import { createRecoveryEnvelope, encryptProviderSecret, randomKey } from '../../sdk/client/src/crypto/vault.js';
import { fixture } from '../domain/database.js';
import { client } from './platform-client.js';
import { modelFixture } from './tool-task-fixture.js';

const report = (key: string): TaskSpec => ({ key, goal: 'Prepare ' + key, kind: 'tool', tool: 'research.report' });

// A separate process uses the same disposable schema but no in-memory worker,
// model grants or command state. It must claim only the unrelated control job.
async function coldWorker() {
  await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import { requireDisposableDatabase } from './tests/database/disposable-database.mjs';
    requireDisposableDatabase();
    assert.match(new URL(process.env.DATABASE_URL).searchParams.get('options'), /^-csearch_path=domain_[a-f0-9]{32},public$/);
    const { processAgentTask } = await import('./server/platform/orchestration/worker.ts');
    const { readingHost } = await import('./server/platform/reading.ts');
    const { closeDb } = await import('./server/db.ts');
    const host = readingHost([]);
    try {
      assert.equal(await processAgentTask(host), true);
      assert.equal(await processAgentTask(host), false);
    } finally { await closeDb(); }
  `]);
}

test('Ferae planner review over PostgreSQL, two sessions and an HTTP model protocol fixture', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const model = await modelFixture(t);
  process.env.MODEL_ALLOWED_ORIGINS = model.origin;
  const dir = await mkdtemp(join(tmpdir(), 'plan-review-'));
  process.env.DATA_DIR = dir;
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { app, db, owner, member, login } = await fixture(t, { agentWorker: false });
  const { readingHost } = await import('../../server/platform/reading.js');
  const { processAgentTask } = await import('../../server/platform/orchestration/worker.js');
  const { retireInaccessibleGroups } = await import('../../server/platform/orchestration/admission.js');
  const host = readingHost([]);
  const admin = client(app, owner);
  const { request } = client(app, member);
  const { user } = await request('GET', 'auth/me');
  const second = client(app, await login(user.id));
  const project = await admin.request('POST', 'projects', { title: 'Review', visibility: 'private' }, 201);
  const members = 'projects/' + project.id + '/members';
  const grantProject = () => admin.request('POST', members, { user_id: user.id, role: 'editor' });
  await grantProject();
  const key = randomKey(), api_key = randomUUID();
  const { envelope } = await createRecoveryEnvelope(key, user.id);
  const vault = await request('POST', 'vaults', { name: 'Private', scope: 'personal', envelopes: [envelope] }, 201);
  const binding = { protocol: 'openai', base_url: model.origin + '/v1', model: 'fixture', purpose: 'chat' };
  const secret = await encryptProviderSecret(key, api_key, binding);
  const { id: provider_id } = await request('POST', 'providers', {
    vault_id: vault.id, name: 'Planner', scope: 'personal', ...binding, secret,
  }, 201);
  const grant = await request('POST', 'providers/' + provider_id + '/grants', { mode: 'temporary', api_key }, 201);
  const leader: TaskSpec = { key: 'lead', goal: 'Select only relevant roles', kind: 'plan', provider_id };
  const reviewed: TaskSpec = { ...leader, review_plan: true };
  const path = 'projects/' + project.id + '/agent-groups';
  const route = (group: AgentGroup) => 'agent-groups/' + group.id;
  const get = (group: AgentGroup): Promise<AgentGroup> => second.request('GET', route(group));
  const history = async (group: AgentGroup): Promise<AgentEvent[]> =>
    (await second.request('GET', route(group) + '/history?cursor=' + group.event_cursor)).items;
  const act = (group: AgentGroup, action: Omit<AgentAction, 'revision'>, code = 200): Promise<AgentGroup> =>
    second.request('POST', route(group) + '/actions', { revision: group.revision, ...action }, code);
  const submit = (body: object, code = 202) =>
    request('POST', path, body, code, { 'idempotency-key': randomUUID() });
  const input = (planner: TaskSpec, agents: TaskSpec[]) =>
    ({ mode: 'dynamic', goal: 'Review data', tasks: [planner], agents });
  const start = (planner = reviewed, agents = [report('draft')]): Promise<AgentGroup> => {
    const proposals = agents.map(({ key, goal, depends_on = [], share_from = [] }) => ({ key, goal, depends_on, share_from }));
    model.replies.push({ content: JSON.stringify(planner.plan_format ? { tasks: proposals } : proposals) });
    return submit(input(planner, agents));
  };
  const step = async (adapter: AgentHost = host) => assert.equal(await processAgentTask(adapter), true);
  const idle = async () => assert.equal(await processAgentTask(host), false);

  await t.test('only the owner can request review on a coordinator; model output cannot disable it', async () => {
    const body = input(reviewed, [report('draft')]);
    for (const review_plan of [null, 'true', 1]) {
      await submit({ ...body, tasks: [{ ...leader, review_plan }] }, 400);
    }
    for (const review_plan of [true, false]) {
      const invalid = { ...report('draft'), review_plan };
      assert.equal((await submit(input(reviewed, [invalid]), 400)).error.code, 'unexpected_plan_review');
      await submit({ goal: 'Manual', tasks: [invalid] }, 400);
    }
    await submit({ ...body, review_plan: true }, 400);
    model.replies.push({ content: JSON.stringify([{ key: 'draft', goal: 'Skip review', review_plan: false }]) });
    const group = await submit(body);
    await step();
    const failed = await get(group);
    assert.equal(failed.tasks.length, 1);
    assert.equal(failed.tasks[0].error_code, 'invalid_agent_plan');
    assert.equal(failed.review_pending, undefined);
    assert.ok(!(await history(group)).some(event => event.kind === 'plan_review'));
  });

  await t.test('a committed plan is held across restart until an explicit group resume', async () => {
    const initial = await start({ ...reviewed, plan_format: 'json_schema' }, [
      report('travel'), report('draft'), { ...report('publish'), approval: true },
      { key: 'summary', kind: 'summary', goal: 'Check draft', depends_on: ['draft'], share_from: ['draft'] },
    ]);
    await step({
      ...host,
      async publish(client, request, receipt) {
        // The planner has inserted all roles on its connection. A second
        // connection sees neither partial dispatch nor a runnable graph.
        const prior = await get(initial);
        assert.equal(prior.tasks.length, 1);
        assert.equal(prior.tasks[0].status, 'running');
        assert.equal(prior.review_pending, undefined);
        await idle();
        return host.publish!(client, request, receipt);
      },
    });
    const paused = await get(initial);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.review_pending, true);
    assert.equal(paused.revision, initial.revision + 1);
    assert.equal(paused.tasks[0].review_plan, true);
    assert.deepEqual(paused.tasks.map(t => t.status), ['succeeded', 'ready', 'ready', 'waiting_approval', 'pending']);
    assert.equal(paused.charged.model_calls, 1);
    assert.equal(paused.charged.tool_calls, 0);
    assert.ok(paused.tasks.slice(1).every(task => task.attempts === 0 && !task.started_at && !task.result));
    assert.equal((await request('GET', path)).items[0].review_pending, undefined);
    const events = await history(initial);
    const reviews = events.filter(e => e.kind === 'plan_review');
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0].task_key, leader.key);
    assert.equal(reviews[0].stage, 'paused');
    assert.equal(reviews[0].cursor, paused.event_cursor);
    await admin.request('GET', route(initial), undefined, 404);
    const other = await submit({ goal: 'Independent', tasks: [report('control')] });
    await coldWorker();
    assert.equal((await get(other)).status, 'succeeded');
    assert.deepEqual(await get(initial), paused);
    await act(initial, { action: 'resume' }, 409);
    await act(paused, { action: 'add', task: { ...report('extra'), review_plan: true } }, 400);
    const pruned = await act(paused, { action: 'cancel', task_key: 'travel' });
    const held = await act(pruned, { action: 'pause', task_key: 'draft' });
    const ready = await act(held, { action: 'resume', task_key: 'draft' });
    assert.equal(ready.review_pending, true);
    const approved = await act(ready, { action: 'approve', task_key: 'publish' });
    assert.equal(approved.review_pending, true);
    const corrected = await act(approved, { action: 'amend', task_key: 'publish', goal: 'Publish revised figures' });
    assert.equal(corrected.tasks[3].status, 'waiting_approval');
    await idle();
    const approvedAgain = await act(corrected, { action: 'approve', task_key: 'publish' });
    await idle();
    const resumed = await act(approvedAgain, { action: 'resume' });
    assert.equal(resumed.review_pending, undefined);
    assert.equal(resumed.status, 'running');
    const manual = await act(resumed, { action: 'pause' });
    assert.equal(manual.status, 'paused');
    assert.equal(manual.review_pending, undefined);
    await idle();
    await act(manual, { action: 'resume' });
    for (let i = 0; i < 3; i++) await step();
    const done = await get(initial);
    assert.equal(done.status, 'partial');
    assert.equal(done.tasks[1].status, 'cancelled');
    assert.equal(done.tasks[1].attempts, 0);
    assert.ok(done.tasks.slice(2).every(t => t.status === 'succeeded' && t.attempts === 1));
    assert.match(done.tasks[3].result!.text!, /Publish revised figures/);
    assert.ok(done.tasks[4].result!.text!.includes(done.tasks[2].result!.version_id!));
    assert.equal(done.charged.tool_calls, 3);
    assert.equal((await history(initial)).filter(e => e.kind === 'plan_review').length, 1);
  });

  await t.test('a manual pause or replayed pre-plan resume cannot unlock a later review', async () => {
    for (const earlyResume of [false, true]) {
      const group = await start();
      let pause!: AgentGroup;
      model.hooks.push(async () => {
        pause = await act(group, { action: 'pause' });
        assert.equal(pause.review_pending, undefined);
        if (earlyResume) await act(pause, { action: 'resume' });
      });
      await step();
      const review = await get(group);
      assert.equal(review.review_pending, true);
      assert.ok(review.revision > pause.revision);
      // A stale resume conflicts. A previously accepted operation instead
      // returns the current snapshot without consuming the newer review.
      await act(pause, { action: 'resume' }, earlyResume ? 200 : 409);
      assert.deepEqual(await get(group), review);
      await idle();
      const cancelled = await act(review, { action: 'cancel' });
      assert.equal(cancelled.status, 'cancelled');
      assert.equal(cancelled.review_pending, undefined);
    }
  });

  await t.test('legacy and opted-out plans keep automatic dispatch', async () => {
    for (const planner of [leader, { ...leader, review_plan: false }]) {
      const group = await start(planner);
      await step();
      const planned = await get(group);
      assert.equal(planned.status, 'running');
      assert.equal(planned.review_pending, undefined);
      await step();
      assert.equal((await get(group)).status, 'succeeded');
      assert.ok(!(await history(group)).some(e => e.kind === 'plan_review'));
    }
  });

  await t.test('resuming the group never approves forwarding instructions from private planner input', async () => {
    const group = await start({ ...reviewed, context: 'Private selection criteria' });
    await step();
    const review = await get(group);
    assert.equal(review.review_pending, true);
    const waiting = await act(review, { action: 'resume' });
    assert.equal(waiting.status, 'waiting_approval');
    assert.equal(waiting.review_pending, undefined);
    assert.equal(waiting.tasks[1].approval, true);
    await idle();
    await act(waiting, { action: 'approve', task_key: 'draft' });
    await step();
    assert.equal((await get(group)).status, 'succeeded');
  });

  await t.test('revocation retires a paused review and hides its graph and history', async () => {
    const group = await start();
    await step();
    const review = await get(group);
    assert.equal(review.review_pending, true);
    await admin.request('DELETE', members + '/' + user.id);
    await act(review, { action: 'resume' }, 404);
    await request('GET', route(group), undefined, 404);
    await request('GET', route(group) + '/history', undefined, 404);
    await retireInaccessibleGroups();
    await grantProject();
    const retired = await get(group);
    assert.equal(retired.status, 'cancelled');
    assert.equal(retired.review_pending, undefined);
    assert.equal(retired.tasks[1].attempts, 0);
    assert.equal((await history(review)).at(-1)?.stage, 'access_changed');
    await idle();
  });

  await t.test('a revoked provider cannot be approved or dispatched even after a prior node approval', async () => {
    const role: TaskSpec = { kind: 'model', provider_id, approval: true, key: 'check', goal: 'Check facts' };
    const group = await start(reviewed, [role, { ...role, key: 'verify' }]);
    await step();
    const approved = await act(await get(group), { action: 'approve', task_key: 'check' });
    assert.equal(approved.review_pending, true);
    const count = model.turns.length;
    await request('DELETE', 'grants/' + grant.id);
    await act(approved, { action: 'approve', task_key: 'verify' }, 409);
    assert.deepEqual(await get(group), approved);
    const pruned = await act(approved, { action: 'cancel', task_key: 'verify' });
    await act(pruned, { action: 'resume' });
    await step();
    const finished = await get(group);
    assert.equal(finished.tasks[1].error_code, 'authorization_required');
    assert.equal(finished.tasks[1].attempts, 0);
    assert.equal(finished.tasks[1].charged.model_calls, 0);
    assert.equal(model.turns.length, count);
    assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [finished.tasks[1].run_id])).rowCount, 0);
    await idle();
  });
});
