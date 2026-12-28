import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { zipSync } from 'fflate';
import type { AgentGroup, TaskSpec } from '../../domain-sdk/agent-types.js';
import { connectReading } from '../../domain-sdk/reading.js';
import { createRecoveryEnvelope, encryptBytes, encryptProviderSecret, randomKey } from '../../sdk/client/src/crypto/vault.js';
import { fixture } from '../domain/database.js';
import { client, until } from '../agents/platform-client.js';
import { modelFixture } from '../agents/tool-task-fixture.js';

function pack(tag: string) {
  return zipSync({
    '.mcp.json': Buffer.from('{"archive":{"type":"http","url":"https://fixture.example/mcp"}}'),
    '.claude-plugin/plugin.json': Buffer.from('{"name":"writing"}'),
    'skills/style/SKILL.md': Buffer.from([
      '---', 'description: Use the style guide', 'disable-model-invocation: true', '---',
      'House style ' + tag + '. Write about $ARGUMENTS. Session ${CLAUDE_SESSION_ID}.',
      '!\x60echo NEVER_RUN\x60',
    ].join('\n')),
    'skills/style/private.txt': Buffer.from('NOT_ATTACHED'),
    'skills/model/SKILL.md': Buffer.from('---\nuser-invocable: false\n---\nMODEL_ONLY'),
    'skills/other/SKILL.md': Buffer.from('NOT_GRANTED'),
    'skills/huge/SKILL.md': Buffer.from('a'.repeat(24577)),
    'skills/mistake/SKILL.md': Buffer.from('---\ndescription: Safe description\n---\nDo not send Bearer fixture-secret-only'),
  });
}

test('approved text skills reuse model grants, consent, budget, versions and the durable step ledger', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const server = await modelFixture(t);
  process.env.MODEL_ALLOWED_ORIGINS = server.origin;
  process.env.TOOL_ALLOWED_ORIGINS = 'https://fixture.example';
  const tmp = await mkdtemp(join(tmpdir(), 'ferae-agent-skill-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  process.env.DATA_DIR = tmp;
  const { app, db, owner, member, login } = await fixture(t);
  const { startAgentWorker } = await import('../../server/platform/orchestration/index.js');
  const { readingHost } = await import('../../server/platform/reading.js');
  const host = readingHost([]);
  let beforeLoad: (() => Promise<void>) | undefined;
  const stop = startAgentWorker({
    ...host,
    execute(request) {
      return host.execute({ ...request, async progress(stage) {
        if (stage === 'preparing_context' && request.task.skill) await beforeLoad?.();
        await request.progress(stage);
      } });
    },
  });
  try {
    const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
    const admin = client(app, owner);
    const { request } = client(app, member);
    const { user } = await request('GET', 'auth/me');
    const { id: project_id } = await request('POST', 'projects', { title: 'Personal', visibility: 'private' }, 201);
    const sdk = connectReading({ api, project_id, headers: member });
    const { agents } = sdk;
    const token = 'fixture-' + randomUUID(), key = randomKey();
    const { envelope } = await createRecoveryEnvelope(key, user.id);
    const vault = await request('POST', 'vaults', { name: 'Private', scope: 'personal', envelopes: [envelope] }, 201);
    const binding = { protocol: 'openai', base_url: server.origin + '/v1', model: 'fixture', purpose: 'chat' };
    const secret = await encryptProviderSecret(key, token, binding);
    const { id: provider_id } = await request('POST', 'providers',
      { vault_id: vault.id, name: 'Fixture', scope: 'personal', ...binding, secret }, 201);
    await request('POST', 'providers/' + provider_id + '/grants', { mode: 'temporary', api_key: token }, 201);
    const { path, staged } = await admin.stage(pack('v1'));
    assert.equal((await agents.options()).skills, undefined);
    const permissions = ['style', 'model', 'huge', 'mistake'];
    const active = await admin.enable(path, { version: staged.version, skills: permissions });
    const input = { installation_id: active.id, package_id: active.package_id, grant_revision: active.grant_revision,
      name: 'style', arguments: ['eclipse'] };
    const preview = await agents.previewSkill(input);
    const { selection } = preview;
    const task: TaskSpec = { key: 'writer', kind: 'model', goal: 'Write a line', provider_id,
      skill: selection, approval: true, output_kind: 'markdown' };
    const graph = (changes: Partial<TaskSpec> = {}) => ({ goal: 'Style', tasks: [{ ...task, ...changes }] });
    const approve = async (g: AgentGroup) => agents.act(g.id,
      { revision: g.revision, action: 'approve', task_key: 'writer' });
    const wait = (id: string) => until(() => agents.show(id), g => ['failed', 'succeeded'].includes(g.status));

    await t.test('only user-invocable granted skills appear, with no shell expansion or session identity', async () => {
      const options = await agents.options();
      assert.deepEqual(options.skills?.map(s => s.name), ['huge', 'mistake', 'style']);
      const option = options.skills!.find(s => s.name === 'style')!;
      assert.equal((await agents.previewSkill(option)).qualified, 'writing:style');
      assert.deepEqual(await agents.previewSkill(selection), preview);
      await assert.rejects(agents.previewSkill({ ...selection, sha256: '0'.repeat(64) }), { code: 'skill_digest_mismatch' });
      await request('POST', 'projects/' + project_id + '/agent-skill-preview', option, 400);
      assert.equal(preview.qualified, 'writing:style');
      assert.match(preview.text, /House style v1. Write about eclipse. Session \[private\]/);
      assert.doesNotMatch(JSON.stringify(options), /House style|NOT_ATTACHED|MODEL_ONLY|NOT_GRANTED|fixture-secret/);
      assert.doesNotMatch(preview.text, /NEVER_RUN|NOT_ATTACHED|MODEL_ONLY|NOT_GRANTED/);
      assert.equal(selection.sha256, createHash('sha256').update(preview.text).digest('hex'));
      await admin.request('POST', 'projects/' + project_id + '/agent-skill-preview', input, 404);
      for (const name of ['other', 'model']) await assert.rejects(agents.previewSkill({ ...input, name }), { code: 'plugin_not_enabled' });
      await assert.rejects(agents.previewSkill({ ...input, package_id: randomUUID() }), { code: 'plugin_not_enabled' });
      await assert.rejects(agents.previewSkill({ ...input, name: 'huge' }), { code: 'skill_too_large' });
      await assert.rejects(agents.previewSkill({ ...input, name: 'mistake' }), { code: 'agent_sensitive_input' });
      const sensitive = { ...input, arguments: ['Authorization: Bearer fixture-not-a-key'] };
      await assert.rejects(agents.previewSkill(sensitive), { code: 'agent_sensitive_input' });
      await assert.rejects(agents.start(graph({ skill: { ...selection, ...sensitive } })), { code: 'agent_sensitive_input' });
      for (const patch of [{ approval: false }, { kind: 'tool' as const }, { model_tools: ['csv.stats' as const] }]) {
        await assert.rejects(agents.start(graph(patch)), { code: 'invalid_agent_skill' });
      }
      await assert.rejects(agents.start(graph({ skill: { ...selection, arguments: ['changed'] } })), { code: 'plugin_not_enabled' });
      assert.equal(server.turns.length, 0);
    });

    await t.test('the parent and task must fund the local load before any model dispatch', async () => {
      for (const body of [{ ...graph(), budget: { tool_calls: 0 } }, graph({ budget: { tool_calls: 0 } })]) {
        const pending = await agents.start(body);
        await approve(pending);
        const result = await wait(pending.id);
        assert.equal(result.tasks[0].error_code, 'budget_exhausted');
        assert.equal(result.charged.model_calls, 0);
      }
      const tiny = await agents.start(graph({ budget: { input_tokens: 24 } }));
      await approve(tiny);
      const result = await wait(tiny.id);
      assert.equal(result.tasks[0].error_code, 'budget_exhausted');
      assert.equal(result.charged.tool_calls, 1);
      assert.equal(result.charged.model_calls, 0);
      assert.equal(server.turns.length, 0);
    });

    let version: string;
    await t.test('a new session approves exactly the previewed text and charges one tool and one model', async () => {
      const idempotency = randomUUID();
      const pending = await agents.start(graph(), idempotency);
      assert.equal(pending.status, 'waiting_approval');
      const fresh = connectReading({ api, project_id, headers: await login(user.id) });
      assert.deepEqual((await fresh.agents.show(pending.id)).tasks[0].skill, selection);
      server.replies.push({ content: 'Approved output.' });
      const approval = { revision: pending.revision, action: 'approve' as const, task_key: 'writer' };
      await fresh.agents.act(pending.id, approval);
      const done = await wait(pending.id);
      assert.equal(done.status, 'succeeded', done.tasks[0].error_code ?? undefined);
      assert.equal((await agents.start(graph(), idempotency)).id, pending.id);
      await agents.act(pending.id, approval);
      assert.equal(server.turns.length, 1);
      const sent = server.turns[0];
      assert.equal(sent.tools, undefined);
      assert.equal(JSON.parse(sent.messages[1].content).skill, preview.text);
      assert.doesNotMatch(JSON.stringify(sent), /NOT_ATTACHED|NOT_GRANTED|MODEL_ONLY|NEVER_RUN/);
      const [{ run_id, usage, result }] = done.tasks;
      version = result!.version_id!;
      const { items } = await agents.steps(done.id, run_id);
      assert.deepEqual(items.map(s => s.tool), ['model', 'skill.load']);
      assert.ok(items.every(s => s.status === 'succeeded' && s.evidence === 'none'));
      for (const [counter, value] of Object.entries({ model_calls: 1, tool_calls: 1, input_tokens: 50, output_tokens: 20 })) {
        assert.equal(Reflect.get(usage, counter), value);
        assert.equal(Reflect.get(done.charged, counter), value);
        assert.equal(items.reduce((n, s) => n + Number(Reflect.get(s.usage, counter) ?? 0), 0), value);
      }
      const stored = await db.query('SELECT t.spec,t.pin,j.payload FROM agent_tasks t JOIN research_jobs j ON t.job_id=j.id WHERE j.id=$1', [run_id]);
      assert.doesNotMatch(JSON.stringify([stored.rows, done, items]), /House style|NOT_ATTACHED|NOT_GRANTED|MODEL_ONLY|NEVER_RUN/);
      assert.ok(!JSON.stringify([stored.rows, done, items, sent]).includes(token));
      await admin.request('GET', 'agent-runs/' + run_id + '/steps', undefined, 404);
    });

    await t.test('dynamic selection carries no skill body into the planner and still waits for consent', async () => {
      server.replies.push({ content: JSON.stringify([{ key: 'writer', goal: 'Adjust style' }]) });
      const group = await agents.start({ goal: 'Plan', mode: 'dynamic',
        tasks: [{ kind: 'plan', key: 'lead', goal: 'Select a writer', provider_id }], agents: [task] });
      const waiting = await until(() => agents.show(group.id), g => g.status !== 'running');
      assert.equal(waiting.status, 'waiting_approval');
      assert.deepEqual(waiting.tasks[1].skill, selection);
      assert.doesNotMatch(JSON.stringify(server.turns.at(-1)), /House style|eclipse|SKILL.md/);
      await agents.act(group.id, { revision: waiting.revision, action: 'cancel' });
    });

    await t.test('revocation interrupts the provider and a same-name upgrade cannot revive pinned requests', async () => {
      const pending = await agents.start(graph());
      const current = await agents.start(graph());
      server.replies.push({ content: 'Late result must be discarded' });
      server.hooks.push(async () => { await admin.request('POST', path + '/disable', { version: active.version }); });
      await approve(current);
      const done = await wait(current.id);
      assert.equal(done.tasks[0].error_code, 'plugin_not_enabled');
      assert.equal(done.tasks[0].result, null);
      assert.equal(done.charged.model_calls, 1);
      assert.equal(done.charged.tool_calls, 1);
      assert.equal((await agents.execution(done.id, done.tasks[0].run_id)).outputs.length, 0);
      assert.equal((await agents.options()).skills, undefined);
      assert.equal(Buffer.from(await sdk.download(version)).toString(), 'Approved output.');
      const next = await admin.stage(pack('v2'));
      const replacement = await admin.enable(next.path, { version: next.staged.version, skills: permissions });
      const changed = await agents.previewSkill({ ...input, installation_id: replacement.id,
        package_id: replacement.package_id, grant_revision: replacement.grant_revision });
      assert.notEqual(changed.selection.sha256, selection.sha256);
      await assert.rejects(approve(pending), { code: 'plugin_not_enabled' });
      await assert.rejects(agents.start(graph()), { code: 'plugin_not_enabled' });
      process.env.PLUGINS_ENABLED = 'false';
      assert.equal((await agents.options()).skills, undefined);
      await assert.rejects(agents.start(graph({ skill: changed.selection })), { code: 'plugins_disabled' });
      await assert.rejects(agents.previewSkill(input), { code: 'plugins_disabled' });
      assert.equal(server.turns.length, 3);
      process.env.PLUGINS_ENABLED = 'true';
    });

    await t.test('revoking an unused skill before its ledger reservation charges zero', async () => {
      const entry = await admin.stage(pack('revoked-before-load'));
      const live = await admin.enable(entry.path, { version: entry.staged.version, skills: permissions });
      const pinned = await agents.previewSkill({ ...input, installation_id: live.id, package_id: live.package_id,
        grant_revision: live.grant_revision });
      beforeLoad = async () => { await admin.request('POST', entry.path + '/disable', { version: live.version }); };
      const pending = await agents.start(graph({ skill: pinned.selection }));
      await approve(pending);
      const done = await wait(pending.id);
      beforeLoad = undefined;
      assert.equal(done.tasks[0].error_code, 'plugin_not_enabled');
      assert.equal((await agents.steps(done.id, done.tasks[0].run_id)).items.length, 1);
      assert.equal(server.turns.length, 3);
      for (const field of ['tool_calls', 'model_calls', 'input_tokens', 'output_tokens']) {
        assert.equal(Reflect.get(done.charged, field), 0, field);
        assert.equal(Reflect.get(done.tasks[0].usage, field), 0, field);
      }
    });

    await t.test('a grant revoked during planning rejects the entire dispatch but preserves actual model use', async () => {
      const entry = await admin.stage(pack('revoked-during-plan'));
      const live = await admin.enable(entry.path, { version: entry.staged.version, skills: permissions });
      const pinned = await agents.previewSkill({ ...input, installation_id: live.id, package_id: live.package_id,
        grant_revision: live.grant_revision });
      server.replies.push({ content: JSON.stringify([{ key: 'writer', goal: 'Do not dispatch' }]) });
      server.hooks.push(async () => { await admin.request('POST', entry.path + '/disable', { version: live.version }); });
      const group = await agents.start({ goal: 'Plan around an active skill', mode: 'dynamic',
        tasks: [{ kind: 'plan', key: 'lead', goal: 'Choose a role', provider_id }],
        agents: [{ ...task, skill: pinned.selection }] });
      const done = await wait(group.id);
      assert.equal(done.tasks.length, 1);
      assert.equal(done.tasks[0].error_code, 'plugin_not_enabled');
      assert.equal(done.tasks[0].result, null);
      assert.equal(server.turns.length, 4);
      for (const [field, value] of Object.entries({ model_calls: 1, input_tokens: 50, output_tokens: 20 })) {
        assert.equal(Reflect.get(done.charged, field), value, field);
        assert.equal(Reflect.get(done.tasks[0].usage, field), value, field);
      }
    });

    await t.test('an admin losing an MCP grant interrupts remote work but not a member using only text', async () => {
      const entry = await admin.stage(pack('mixed'));
      const manager = (await admin.request('GET', 'auth/me')).user;
      const key = randomKey();
      const workspaceVault = await admin.request('POST', 'vaults', {
        name: 'Workspace', scope: 'workspace', envelopes: [(await createRecoveryEnvelope(key, manager.id)).envelope],
      }, 201);
      const canary = randomUUID();
      const secret = await encryptBytes(key, Buffer.from(canary),
        'vibe-reading:plugin:v1:' + entry.staged.id + ':archive:' + workspaceVault.id);
      await admin.request('PUT', entry.path + '/secrets/archive', {
        version: entry.staged.version, mode: 'temporary', vault_id: workspaceVault.id, ciphertext: secret, api_key: canary,
      });
      const updated = await admin.request('GET', entry.path);
      const live = await admin.enable(entry.path, { version: updated.version, skills: permissions });
      const pinned = await agents.previewSkill({ ...input, installation_id: live.id, package_id: live.package_id,
        grant_revision: live.grant_revision });
      const { transaction } = await import('../../server/db.js');
      const { revokePluginGrants } = await import('../../server/plugins/secret-grants.js');
      const { tracked } = await import('../../server/plugins/inflight.js');
      server.replies.push({ content: 'Text-only reply' });
      server.hooks.push(async () => {
        // Serve the member's actual HTTP turn while the same package has
        // an open, separately authorized remote channel. No external network.
        await assert.rejects(tracked(live.id, false, new AbortController().signal, async channel => {
          await transaction(client => revokePluginGrants(client, manager.id, workspaceVault.id));
          assert.ok(channel.aborted);
        }), { code: 'plugin_not_enabled' });
      });
      const pending = await agents.start(graph({ skill: pinned.selection }));
      await approve(pending);
      const done = await wait(pending.id);
      assert.equal(server.turns.length, 5);
      assert.ok(!JSON.stringify([server.turns, done]).includes(canary));
      assert.equal(done.status, 'succeeded', done.tasks[0].error_code ?? undefined);
      assert.equal(done.tasks[0].result?.text, 'Text-only reply');
      assert.equal(done.tasks[0].usage.model_calls, 1);
      assert.equal((await db.query('SELECT 1 FROM plugin_secret_grants')).rowCount, 0);
    });
  } finally { await stop(); }
});
