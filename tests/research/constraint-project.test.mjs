import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { capabilityProject } from '../contracts/capability-project.mjs';

test(
  'project constraints and narrowly delegated approvals',
  {
    skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
  },
  async (t) => {
    const { db, project, owner, editor, outsider, api, save } = await capabilityProject(t);
    const { registerResultValidator } = await import('../../server/constraints/enforce.ts');
    const { submitRun, readRun } = await import('../../server/runs/store.ts');
    const { processRun } = await import('../../server/runs/executor.ts');
    const { completeVersion } = await import('../../server/runs/versions.ts');
    const { digest } = await import('../../server/research/text.ts');
    const base = '/projects/' + project;
    const rules = base + '/constraints',
      approvals = base + '/run-approvals';
    const review = (policy, action, user = owner, status = 200) =>
      api(
        user,
        rules + '/' + policy.constraint_id + '/review',
        { action, revision: policy.revision, reason: '复核实际测量' },
        status,
      );
    async function activate(rule, previous) {
      const update = previous
        ? { constraint_id: previous.constraint_id, expected_revision: previous.revision }
        : {};
      const policy = await api(editor, rules, { ...update, rule, title: '实测约束', reason: '手工核验' });
      assert.equal(policy.status, 'proposed');
      return review(policy, 'approve');
    }
    const scope = { kind: 'measurement' };
    const proof = 'calibrated-v1';
    registerResultValidator(proof, ({ inputs, output }) => {
      if (inputs.length !== 1) return;
      const raw = JSON.parse(inputs[0].toString());
      const data = JSON.parse(output.toString());
      if (!raw.sample || raw.sample !== data.sample || data.mass_g !== raw.measured_g) return;
      return { mass: { value: raw.measured_g, unit: 'g' } };
    });
    const limit = (value) => ({
      scope,
      check: {
        type: 'quantity',
        field: 'mass',
        from: { source: 'result', validator: proof },
        comparison: 'max',
        limit: { value, unit: 'kg' },
      },
    });
    const a = await save(owner, 'sensor', { sample: 'a', material: '6061', measured_g: 3000 });
    const b = await save(owner, 'sensor', { sample: 'b', material: '6061', measured_g: 3001 });
    const c = await save(owner, 'sensor', { sample: 'c', material: 'steel', measured_g: 2000 });
    const operation = (row = a) => ({
      project_id: project,
      kind: 'measurement',
      input_version_ids: [row.id],
      tool: 'weigh',
      version: '1',
      environment: 'local',
    });
    let beforeReturn,
      submissions = 0;
    const adapter = {
      tool: 'weigh',
      version: '1',
      environment: 'local',
      enabled: () => true,
      idempotent: true,
      async lookup() {
        return { status: 'missing' };
      },
      async cancel() {},
      async submit(request) {
        submissions++;
        const parts = [];
        for await (const chunk of request.read(request.input.input_version_ids[0])) parts.push(chunk);
        const data = JSON.parse(Buffer.concat(parts).toString());
        const bytes = Buffer.from(
          JSON.stringify({ sample: data.sample, mass_g: data.measured_g, claim: '模型说合格' }),
        );
        if (beforeReturn) await beforeReturn();
        return {
          status: 'succeeded',
          content: { byte_size: bytes.length, sha256: digest(bytes) },
          bytes: (async function* () {
            yield bytes;
          })(),
        };
      },
    };
    const submit = (input, key = randomUUID(), actor = editor) => submitRun(actor, input, key, [adapter]);
    async function run(input) {
      const job = await submit(input);
      assert.equal(await processRun(adapter), true);
      return readRun(owner, job.id);
    }

    let current;
    await t.test('history, drafts and manager decisions stay inside the project', async () => {
      const draft = await api(editor, rules, {
        rule: limit(3),
        reason: '实测值',
        title: '质量上限',
        status: 'draft',
      });
      await api(outsider, rules, undefined, 404);
      assert.equal((await api(owner, rules)).items.length, 0);
      await review(draft, 'submit', owner, 403);
      await review(draft, 'submit', editor);
      await review(draft, 'approve', editor, 403);
      current = await review(draft, 'approve');
      assert.equal(current.status, 'active');
      await review(draft, 'approve', owner, 409);
      const history = (await api(owner, rules + '?history=true')).items[0];
      assert.deepEqual(
        history.events.map((e) => e.action),
        ['draft', 'submit', 'approve'],
      );
      assert.equal((await api(owner, base + '/knowledge/search', { q: 'unrelated' })).items.length, 0);
      await activate({
        scope,
        check: { type: 'enum', from: { source: 'input', index: 0 }, field: 'material', values: ['6061'] },
      });
      await assert.rejects(submit(operation(c)), { code: 'constraint_violation' });
      assert.equal(submissions, 0);
    });
    await t.test('3000 g passes and 3001 g fails despite a positive text claim, with no RAG result', async () => {
      const passed = await run(operation(a));
      assert.equal(passed.status, 'succeeded');
      const receipt = await db.query('SELECT checks FROM version_checks WHERE version_id=$1', [
        passed.result.version_id,
      ]);
      assert.equal(receipt.rows[0].checks.length, 2);
      const blocked = await run(operation(b));
      assert.equal(blocked.error_code, 'constraint_violation');
      assert.equal(blocked.result, null);
      assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=$1', [blocked.id])).rowCount, 0);
    });
    await t.test(
      'direct submission cannot replace proof with a model conclusion, and the draft is retained',
      async () => {
        const draft = await save(
          editor,
          'measurement',
          { mass_g: 1, claim: '合格' },
          { input_version_ids: [a.id] },
          false,
        );
        const error = await api(editor, '/artifact-uploads/' + draft.id + '/complete', {}, 422);
        assert.equal(error.error.code, 'constraint_unverified');
        assert.equal((await api(editor, '/artifact-uploads/' + draft.id)).sealed_at, null);
        await api(owner, '/artifact-versions/' + draft.id, undefined, 404);
        await assert.rejects(completeVersion(editor, draft.id), { code: 'constraint_unverified' });
        await api(editor, '/artifact-uploads/' + draft.id, undefined, 200, {}, 'DELETE');
        await api(editor, '/artifact-uploads/' + draft.id, undefined, 404);
      },
    );
    await t.test('fresh rules override the initial snapshot after the solver started', async () => {
      beforeReturn = async () => {
        current = await activate(limit(2.9), current);
      };
      const failed = await run(operation(a));
      beforeReturn = undefined;
      assert.equal(failed.error_code, 'constraint_violation');
      assert.equal(
        (await api(owner, rules + '?history=true')).items.find(
          (r) => r.constraint_id === current.constraint_id && r.revision === 1,
        ).status,
        'superseded',
      );
      current = await activate(limit(3), current);
      assert.equal((await api(owner, rules)).items.length, 2);
    });
    await t.test(
      'two proposals against one revision cannot overwrite each other or deactivate the rule',
      async () => {
        const replacement = {
          constraint_id: current.constraint_id,
          expected_revision: current.revision,
          rule: limit(4),
          reason: '复核',
          title: '待定',
        };
        const results = await Promise.allSettled([
          api(editor, rules, replacement),
          api(owner, rules, replacement),
        ]);
        assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
        const failure = results.find((r) => r.status === 'rejected').reason;
        assert.equal(failure.actual, 409);
        assert.match(failure.message, /constraint_changed/);
        const proposed = results.find((r) => r.status === 'fulfilled').value;
        assert.equal(
          (await api(owner, rules)).items.find((r) => r.constraint_id === current.constraint_id).revision,
          current.revision,
        );
        await review(proposed, 'reject');
        await review(current, 'disable');
      },
    );
    await t.test(
      'protected JSON regions preserve the last user value while allowing independent edits',
      async () => {
        const initial = await save(owner, 'settings', { fixed: { alloy: '6061' }, note: 'a' });
        const policy = await activate({
          scope: { artifact_id: initial.artifact_id.toUpperCase() },
          check: { type: 'protect', field: 'fixed.alloy' },
        });
        assert.equal(policy.rule.scope.artifact_id, initial.artifact_id);
        const target = { artifact_id: initial.artifact_id, expected_version_id: initial.id };
        const rejected = await save(editor, 'settings', { fixed: { alloy: 'steel' } }, target, false);
        await assert.rejects(completeVersion(editor, rejected.id), {
          code: 'constraint_violation',
        });
        await api(editor, '/artifact-uploads/' + rejected.id, undefined, 200, {}, 'DELETE');
        const next = await save(editor, 'settings', { fixed: { alloy: '6061' }, note: 'b' }, target);
        assert.equal(next.parent_id, initial.id);
        await review(policy, 'disable');
      },
    );

    await t.test('ambiguous bytes never certify an unchanged region or an input within its limit', async () => {
      const original = await save(owner, 'calibration', '{"fixed":{"mass":3}}');
      const lock = await activate({
        scope: { artifact_id: original.artifact_id },
        check: { type: 'protect', field: 'fixed' },
      });
      const target = { artifact_id: original.artifact_id, expected_version_id: original.id };
      for (const text of ['{"fixed":{"mass":3.00000000000000001}}', '{"fixed":{"mass":10,"mass":3}}']) {
        const draft = await save(editor, 'calibration', text, target, false);
        await assert.rejects(completeVersion(editor, draft.id), { code: 'constraint_unverified' });
        await api(editor, '/artifact-uploads/' + draft.id, undefined, 200, {}, 'DELETE');
      }
      const same = await save(editor, 'calibration', '{"fixed":{"mass":30e-1}}', target);
      assert.equal(same.parent_id, original.id);
      await review(lock, 'disable');
      const policy = await activate({ scope, check: { ...limit(3).check, from: { source: 'input', index: 0 } } });
      const file = await save(owner, 'sensor', '{"mass":{"value":3000.00000000000001,"unit":"g"}}');
      await assert.rejects(submit(operation(file)), { code: 'constraint_unverified' });
      await review(policy, 'disable');
    });

    await t.test('an exact version rule accepts only its pinned UUID, irrespective of spelling', async () => {
      const policy = await activate({
        scope: { kind: 'trace' },
        check: { type: 'input_version', version_id: a.id.toUpperCase() },
      });
      assert.equal(policy.rule.check.version_id, a.id);
      const rejected = await save(editor, 'trace', { note: 'b' }, { input_version_ids: [b.id] }, false);
      await assert.rejects(completeVersion(editor, rejected.id), { code: 'constraint_violation' });
      await api(editor, '/artifact-uploads/' + rejected.id, undefined, 200, {}, 'DELETE');
      const traced = await save(editor, 'trace', { note: 'a' }, { input_version_ids: [a.id] });
      assert.deepEqual(traced.input_version_ids, [a.id]);
      await review(policy, 'disable');
    });

    let grant;
    const allow = (id, n = 1, expected = 200) =>
      api(
        owner,
        approvals + '/' + id + '/review',
        {
          action: 'approve',
          reason: '允许本次分析',
          expires_at: new Date(Date.now() + 60000).toISOString(),
          max_runs: n,
        },
        expected,
      );
    await t.test(
      'human approval and bounded auto-approval bind input, environment and use count atomically',
      async () => {
        grant = await activate({ scope, check: { type: 'approval', mode: 'budget' } });
        const manual = await save(editor, 'measurement', { sample: 'a', mass_g: 3000 }, { input_version_ids: [a.id] }, false);
        await assert.rejects(completeVersion(editor, manual.id), { code: 'approval_required' });
        assert.equal((await api(editor, '/artifact-uploads/' + manual.id)).sealed_at, null);
        await api(editor, '/artifact-uploads/' + manual.id, undefined, 200, {}, 'DELETE');
        await assert.rejects(submit(operation(a)), { code: 'approval_required' });
        const { id } = await api(editor, approvals, operation());
        await api(
          editor,
          approvals + '/' + id + '/review',
          { action: 'approve', reason: 'self', expires_at: new Date(Date.now() + 60000).toISOString() },
          403,
        );
        await allow(id, 2);
        await assert.rejects(submit({ ...operation(b), approval_id: id }), { code: 'approval_required' });
        await assert.rejects(submit({ ...operation(), environment: 'vps', approval_id: id }), {
          code: 'tool_unavailable',
        });
        const key = randomUUID(),
          input = { ...operation(), approval_id: id };
        const first = await submit(input, key);
        assert.equal((await submit(input, key)).id, first.id);
        const racing = await Promise.allSettled([submit(input), submit(input)]);
        assert.equal(racing.filter((r) => r.status === 'fulfilled').length, 1);
        assert.equal(racing.find((r) => r.status === 'rejected').reason.code, 'approval_required');
        await processRun(adapter);
        assert.equal((await readRun(owner, first.id)).status, 'succeeded');
        await api(owner, approvals + '/' + id + '/review', { action: 'revoke', reason: '撤销后续处理' });
        await processRun(adapter);
        assert.equal(
          (await readRun(owner, racing.find((r) => r.status === 'fulfilled').value.id)).error_code,
          'approval_required',
        );
        const record = (await api(owner, approvals)).items.find((r) => r.id === id);
        assert.equal(record.runs.length, 2);
        assert.deepEqual(
          record.events.map((e) => e.action),
          ['approve', 'revoke'],
        );
      },
    );
    await t.test('policy change invalidates previously approved operations, even on a pending job', async () => {
      const { id } = await api(editor, approvals, operation());
      await allow(id);
      const queued = await submit({ ...operation(), approval_id: id });
      grant = await activate({ scope, check: { type: 'approval', mode: 'each' } }, grant);
      const count = submissions;
      await processRun(adapter);
      assert.equal(submissions, count);
      assert.equal((await readRun(owner, queued.id)).error_code, 'approval_required');
      const pending = await api(editor, approvals, operation());
      await allow(pending.id, 5, 409);
      await review(grant, 'disable');
    });
    await t.test('member removal between execution and publication fences late bytes', async () => {
      beforeReturn = () =>
        db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project, editor.id]);
      const failed = await run(operation());
      assert.equal(failed.error_code, 'access_changed');
      assert.equal(failed.result, null);
      await api(editor, rules, undefined, 404);
    });
  },
);
