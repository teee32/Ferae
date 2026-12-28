import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture } from './database.js';
import { connectReading } from '../../domain-sdk/reading.js';
import {
  analyzeBeam,
  BeamApprovalRequired,
  beamTool,
  canAnalyze,
  openBeamStudy,
  regenerateBeamReport,
  sampleBeam,
} from '../../domain-sdk/engineering.js';

test(
  'the non-model engineering application solves and verifies real beam elements through project runs',
  {
    skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
  },
  async (t) => {
    const { app, db, owner, workspace } = await fixture(t, async () => {
      const { projectExecutors } = await import('../../server/handoff/domains.js');
      const { installBeam } = await import('../../server/engineering/beam.js');
      return { executors: [...projectExecutors(), installBeam()] };
    });
    const project_id = randomUUID();
    await db.query(
      `INSERT INTO projects(id,workspace_id,owner_id,title)
    SELECT $1,workspace_id,id,'Beam' FROM users WHERE workspace_id=$2 AND role='owner'`,
      [project_id, workspace],
    );
    const api = (await app.listen({ host: '127.0.0.1', port: 0 })) + '/api/v1';
    const client = connectReading({ project_id, api, headers: owner });
    const count = async () => Number((await db.query('SELECT count(*) FROM executor_runs')).rows[0].count);
    const policies = api + '/projects/' + project_id + '/constraints';
    async function post(url: string, body: object) {
      const response = await fetch(url, {
        headers: { ...owner, 'content-type': 'application/json' },
        method: 'POST',
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 200, await response.clone().text());
      return response.json();
    }
    const quantity = {
      type: 'quantity',
      from: { source: 'result', validator: 'beam-v1' },
      field: 'mass',
      comparison: 'max',
      limit: { value: 3, unit: 'kg' },
    };
    async function rule(check: object, artifact_id?: string) {
      const proposed = await post(policies, {
        title: '试验工况',
        reason: '工程评审',
        rule: { scope: { kind: 'beam-result', artifact_id }, check },
      });
      const updated = await post(policies + '/' + proposed.constraint_id + '/review', {
        revision: proposed.revision,
        action: 'approve',
        reason: '用户确认',
      });
      assert.equal(updated.status, 'active');
    }
    assert.ok(canAnalyze((await client.catalog()).items));
    await rule(quantity);
    await rule({ type: 'enum', from: { source: 'input', index: 0 }, field: 'material', values: ['6061-T6'] });
    const key = randomUUID();
    const stages = new Set<string>();
    // Navigation closes only the observer. Resuming with the request key must
    // reuse the one accepted solve, even if it completed before we reconnect.
    const detach = new AbortController();
    let submitted: string | undefined;
    await assert.rejects(analyzeBeam(client, sampleBeam, {
      key,
      signal: new AbortController().signal,
      detach: detach.signal,
      onProgress(stage, run) {
        if (stage === 'beam-result' && run) {
          submitted = run.id;
          detach.abort();
        }
      },
    }), { name: 'AbortError' });
    assert.ok(submitted);
    assert.equal(await count(), 1);
    assert.notEqual((await client.task(submitted)).status, 'cancelled');
    const a = await analyzeBeam(client, sampleBeam, { key, onProgress: (stage) => stages.add(stage) });
    assert.equal(a.result.run_id, submitted);
    assert.deepEqual([...stages], ['beam-model', 'beam-result', 'csv', 'svg', 'markdown']);
    assert.ok(Math.abs(a.metrics.mass_kg - 2.7) < 1e-12);
    assert.ok(Math.abs(a.metrics.tip_mm - 0.0711658200289) < 1e-9);
    assert.ok(Math.abs(a.metrics.root_mpa - 1.4709975) < 1e-8);
    const data = async (id: string) => Buffer.from(await client.download(id)).toString('utf8');
    const csv = await data(a.csv.id);
    assert.equal(csv.trim().split('\n').length, 18);
    assert.match(csv, /^x_mm,deflection_mm/);
    assert.match(await data(a.chart.id), /<svg/);
    const markdown = await data(a.report.id);
    for (const pin of [a.model, a.result, a.csv, a.chart]) {
      assert.ok(markdown.includes(pin.id));
      assert.ok(markdown.includes(pin.sha256));
    }
    assert.equal((await analyzeBeam(client, sampleBeam, { key })).report.id, a.report.id);
    assert.equal(await count(), 4);
    const b = await analyzeBeam(client, { ...sampleBeam, width_mm: 44 }, { previous: a });
    assert.ok(Math.abs(b.metrics.mass_kg - 2.97) < 1e-12 && b.metrics.tip_mm < a.metrics.tip_mm);
    for (const name of ['model', 'result', 'csv', 'chart', 'report'] as const) {
      assert.equal(b[name].artifact_id, a[name].artifact_id);
      assert.equal(b[name].parent_id, a[name].id);
    }
    const c = await regenerateBeamReport(client, b);
    assert.equal(await count(), 9);
    assert.equal(c.report.parent_id, b.report.id);
    assert.equal(c.result.id, b.result.id);
    const reopened = await openBeamStudy(client, a.report.id);
    assert.equal(reopened.model.id, a.model.id);
    assert.equal(reopened.metrics.mass_kg, a.metrics.mass_kg);
    await assert.rejects(analyzeBeam(client, sampleBeam, { previous: a }), { code: 'version_conflict' });
    const branch = await analyzeBeam(client, { version_id: a.model.id });
    assert.equal(branch.model.id, a.model.id);
    assert.notEqual(branch.report.artifact_id, a.report.artifact_id);
    assert.equal(await count(), 13);
    await assert.rejects(analyzeBeam(client, { ...sampleBeam, material: 'S235' }), {
      code: 'constraint_violation',
    });
    assert.equal(await count(), 13);
    await assert.rejects(analyzeBeam(client, { ...sampleBeam, width_mm: 46 }), { code: 'constraint_violation' });
    const failed = (await db.query("SELECT result,error_code FROM research_jobs WHERE status='failed'")).rows;
    assert.deepEqual(failed, [{ result: null, error_code: 'constraint_violation' }]);
    assert.equal(await count(), 14);
    const invented = JSON.parse(await data(a.result.id));
    invented.samples_mm[2][1] = 0;
    await assert.rejects(
      client.save({ kind: 'beam-result', input_version_ids: [a.model.id] }, JSON.stringify(invented)),
      { code: 'constraint_unverified' },
    );
    const otherChart = await client.save({ kind: 'svg', input_version_ids: [a.csv.id] }, '<svg></svg>');
    const tampered = await client.run(beamTool, {
      kind: 'markdown',
      input_version_ids: [a.model.id, a.result.id, a.csv.id, otherChart.id],
    });
    let terminal = tampered;
    for await (const state of client.subscribe(tampered.id)) terminal = state;
    assert.equal(terminal.status, 'failed');
    assert.equal(terminal.error_code, 'invalid_output');
    const graph = await client.provenance(c.report.id, 'inputs');
    const checked = graph.nodes.find((v) => v.id === c.report.id)!.checks;
    assert.equal(checked.length, 2);
    assert.ok(checked.every((receipt) => receipt.source_version_id === c.result.id));
    // A changed project limit blocks the new report even with a previously
    // compliant result, without editing its historical receipt or bytes.
    await rule({ ...quantity, limit: { value: 2900, unit: 'g' } });
    await assert.rejects(regenerateBeamReport(client, c), { code: 'constraint_violation' });
    assert.equal((await openBeamStudy(client, c.report.id)).result.id, c.result.id);
    assert.deepEqual(
      (await client.provenance(c.report.id, 'inputs')).nodes.find((v) => v.id === c.report.id)!.checks,
      checked,
    );
    assert.equal(branch.result.parent_id, null);
    await rule({ ...quantity, limit: { value: 2699, unit: 'g' } }, branch.result.artifact_id);
    await assert.rejects(regenerateBeamReport(client, branch), { code: 'constraint_violation' });
    process.env.FERAE_DISABLED_DOMAIN_PACKAGES = 'beam-analysis';
    try {
      assert.equal(canAnalyze((await client.catalog()).items), false);
      assert.equal((await openBeamStudy(client, a.report.id)).chart.id, a.chart.id);
      await assert.rejects(regenerateBeamReport(client, c), { code: 'tool_unavailable' });
    } finally {
      delete process.env.FERAE_DISABLED_DOMAIN_PACKAGES;
    }
    // Reaching a protected report must not force a user to submit the solver
    // a second time. Only the blocked admission is retried with a new grant.
    const gate = await client.constraints.propose({
      title: '终审',
      reason: '逐份审阅报告',
      rule: { scope: { kind: 'markdown', actor: 'automation' }, check: { type: 'approval', mode: 'each' } },
    });
    await client.constraints.review(gate.constraint_id, {
      action: 'approve',
      revision: gate.revision,
      reason: '批准',
    });
    const before = await count(),
      reportKey = randomUUID();
    const attempt = await analyzeBeam(client, sampleBeam, { key: reportKey }).catch((error: unknown) => error);
    assert.ok(attempt instanceof BeamApprovalRequired);
    assert.equal(attempt.operation.kind, 'markdown');
    assert.equal(attempt.operation.input_version_ids.length, 4);
    assert.equal(await count(), before + 3);
    const permission = await client.approvals.request(attempt.operation);
    await client.approvals.review(permission.id, {
      action: 'approve',
      max_runs: 1,
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      reason: '核对四个输入',
    });
    const resume = { key: reportKey, approvals: { markdown: permission.id } };
    const accepted = await analyzeBeam(client, sampleBeam, resume);
    assert.deepEqual(accepted.report.input_version_ids, attempt.operation.input_version_ids);
    assert.equal((await analyzeBeam(client, sampleBeam, resume)).report.id, accepted.report.id);
    assert.equal(await count(), before + 4);
    assert.equal((await client.approvals.list()).items.find((item) => item.id === permission.id)?.used_runs, 1);

    await t.test('the exact 6750 g boundary holds for Python results and independently verified publication', async () => {
      const separate = await app.inject({
        method: 'POST', url: '/api/v1/projects', headers: owner, payload: { title: 'Decimal boundary' },
      });
      assert.equal(separate.statusCode, 201);
      const project = connectReading({ project_id: separate.json().id, api, headers: owner });
      const checked = async (value: number) => {
        const cap = await project.constraints.propose({
          title: '质量上限', reason: '以克计量',
          rule: {
            scope: { kind: 'beam-result' },
            check: {
              type: 'quantity', from: { source: 'result', validator: 'beam-v1' }, field: 'mass',
              comparison: 'max', limit: { value, unit: 'g' },
            },
          },
        });
        await project.constraints.review(cap.constraint_id, {
          action: 'approve', revision: cap.revision, reason: '复核边界',
        });
      };
      await checked(6750);
      const model = { ...sampleBeam, width_mm: 100 };
      const solved = await analyzeBeam(project, model);
      assert.equal(solved.metrics.mass_kg, 6.75);
      await checked(6749);
      await assert.rejects(analyzeBeam(project, model), { code: 'constraint_violation' });
      assert.equal((await openBeamStudy(project, solved.report.id)).result.id, solved.result.id);
    });
  },
);
