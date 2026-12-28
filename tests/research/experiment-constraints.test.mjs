import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { capabilityProject } from '../contracts/capability-project.mjs';
import { personalHost } from '../execution/linux-agent-host.mjs';

test('private Linux experiments cannot bypass current project rules at dispatch, retry or sharing', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1' || !process.env.FERAE_TEST_LINUX_AGENT_ROOT,
}, async t => {
  const { db, project, owner, editor, api, save } = await capabilityProject(t);
  const environment = randomUUID();
  const python = execFileSync('python3', ['-I', '-c', 'import sys, venv, ensurepip; print(sys.executable)'], { encoding: 'utf8' }).trim();
  const host = await personalHost(process.env.FERAE_TEST_LINUX_AGENT_ROOT, 'local', owner.id, environment, python);
  t.after(host.close);
  await host.connect('local');
  const base = '/projects/' + project;
  const rules = base + '/constraints';
  const root = base + '/execution';
  const env = root + '/environments/' + environment;
  const tasks = env + '/tasks';
  const manifest = { mode: 'workspace', modules: [], schema: 1 };
  const review = (p, action) => api(owner, rules + '/' + p.constraint_id + '/review',
    { action, revision: p.revision, reason: 'Review experiment' });
  async function activate(check, scope = { actor: 'human', kind: 'environment-snapshot' }) {
    const proposed = await api(editor, rules, { title: 'Workspace', reason: 'Review', rule: { scope, check } });
    const active = await review(proposed, 'approve');
    return () => review(active, 'disable');
  }
  async function run(request) {
    const { id } = await api(owner, tasks, request);
    assert.equal(id, request.id);
    const signal = AbortSignal.timeout(30_000);
    for (;;) {
      const receipt = await api(owner, tasks + '/' + id);
      if (receipt.state !== 'running') {
        assert.equal(receipt.state, 'succeeded', receipt.log);
        return id;
      }
      await delay(100, undefined, { signal });
    }
  }
  const denied = async (url, data, code = 'constraint_violation', status = 422) => {
    assert.equal((await api(owner,url,data,status)).error.code, code);
  };
  await api(owner, root + '/environments', { id: environment, target: 'beam', mode: 'workspace', directory: '' });
  const apply = { id: randomUUID(), kind: 'apply', manifest };
  const submit = { id: randomUUID(), kind: 'submit', manifest,
    command: `printf '%s' '{"verdict":"Approved","mass":"2.7 kg"}' > output.json` };
  await t.test('a human execution ban stops installation, shell and Lab without creating reservations', async () => {
    const release = await activate({ type: 'forbid', operation: 'execute' });
    await denied(tasks, apply);
    await denied(tasks, submit);
    await denied(env + '/actions/lab', {});
    assert.deepEqual((await api(owner, tasks)).items, []);
    await release();
  });
  await run(apply);
  const path = tasks + '/' + submit.id;
  const file = path + '/artifacts/output.json';
  const publish = file + '/publish';
  await t.test('private results stay usable while publication is forbidden', async () => {
    const release = await activate({ type: 'forbid', operation: 'publish' }, {});
    await run(submit);
    assert.equal((await api(owner, file)).verdict, 'Approved');
    await denied(publish, {});
    assert.deepEqual((await api(editor, root)).published, []);
    await release();
  });
  await t.test('the same reservation and an explicit redelivery use current rules and environment', async () => {
    const retry = path + '/retry';
    const release = await activate({ type: 'environment', values: [randomUUID()] }, { tool: 'linux.submit' });
    await denied(retry, {});
    await denied(tasks, submit);
    await release();
    const allow = await activate({ type: 'environment', values: [environment] });
    assert.equal((await api(owner, retry, {})).state, 'succeeded');
    await allow();
    const approval = await activate({ type: 'approval', mode: 'each' });
    await denied(retry, {}, 'approval_required', 403);
    await denied(publish, {}, 'approval_required', 403);
    await approval();
    await api(editor, retry, {}, 404);
  });
  await t.test('a private command cannot attest a result or supply a missing immutable input', async () => {
    const verify = await activate({ type: 'validate', validator: 'beam-v1' });
    await denied(publish, {}, 'constraint_unverified');
    await verify();
    await api(editor, rules, { title: 'Unknown', reason: 'No version', rule: {
      scope: { kind: 'environment-snapshot' }, check: { type: 'input_version', version_id: randomUUID() },
    } }, 404);
    const version = await save(owner, 'json', { measured: 2700 });
    const input = await activate({ type: 'input_version', version_id: version.id });
    await denied(publish, {});
    await input();
    assert.equal((await db.query('SELECT FROM published_artifacts WHERE task_id=$1', [submit.id])).rowCount, 0);
    assert.equal((await api(owner, publish, {})).task_id, submit.id);
    assert.equal((await api(editor, root)).published.length, 1);
    assert.deepEqual((await db.query('SELECT id FROM work_versions')).rows, [{ id: version.id }]);
  });
});
