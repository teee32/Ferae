import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import { requestBeamStudy } from '../../examples/beam-study/agent.js';
import { sampleBeam } from '../../domain-sdk/engineering.js';
import { connectReading } from '../../domain-sdk/reading.js';
import { fixture } from './database.js';

test(
  'a model can request the pinned beam calculation but cannot set scope or declare success',
  {
    skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
  },
  async (t) => {
    const { app, owner, db } = await fixture(t, async () => {
      const { projectExecutors } = await import('../../server/handoff/domains.js');
      const { installBeam } = await import('../../server/engineering/beam.js');
      return { executors: [...projectExecutors(), installBeam()] };
    });
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const project = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: owner,
      payload: { title: 'Beam agent' },
    });
    assert.equal(project.statusCode, 201, project.body);
    const project_id = project.json().id as string;
    const client = connectReading({ project_id, api: origin + '/api/v1', headers: owner });
    const model = await client.save({ kind: 'beam-model' }, JSON.stringify(sampleBeam));
    const changed = await client.commit(model, JSON.stringify({ ...sampleBeam, width_mm: 44 }));
    const selected = (args: object = {}) => ({ id: randomUUID(), name: 'analyze_selected_beam', arguments: args });
    const count = async () => (await db.query('SELECT 1 FROM executor_runs')).rowCount;
    const invoke = (calls: ReturnType<typeof selected>[], key = randomUUID()) =>
      requestBeamStudy(
        client,
        {
          async decide(messages, tools) {
            assert.deepEqual(
              tools.map((t) => t.name),
              ['analyze_selected_beam'],
            );
            const prompt = JSON.stringify({ messages, tools });
            for (const hidden of [model.id, changed.id, owner.cookie, project_id, sampleBeam.material]) {
              assert.equal(prompt.includes(hidden), false);
            }
            return { text: 'the mass is 1 kg', calls };
          },
        },
        model.id,
        { key },
      );
    await assert.rejects(invoke([]), { code: 'analysis_not_requested' });
    await assert.rejects(invoke([selected(), selected()]), { code: 'tool_budget_exceeded' });
    await assert.rejects(invoke([{ ...selected(), name: 'replace_model' }]), { code: 'unexpected_tool' });
    await assert.rejects(invoke([selected({ version_id: changed.id })]), { name: 'ZodError' });
    assert.equal(await count(), 0);
    const key = randomUUID();
    const first = await invoke([selected()], key);
    assert.equal(first.metrics.mass_kg, 2.7);
    assert.equal(first.model.id, model.id);
    const retry = await invoke([selected()], key);
    assert.equal(retry.report.id, first.report.id);
    assert.equal(await count(), 4);
    await t.test(
      'real local model chooses a single operation through the standalone client',
      {
        skip: process.env.FERAE_BEAM_AGENT_TESTS !== '1',
      },
      async () => {
        const url = new URL(process.env.WORKBENCH_MODEL_URL!);
        assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
        const { stdout } = await promisify(execFile)(
          process.execPath,
          ['--import', 'tsx', 'examples/beam-study/agent.ts'],
          {
            env: {
              PATH: process.env.PATH,
              FERAE_PROJECT: project_id,
              FERAE_ORIGIN: origin,
              FERAE_PUBLIC_ORIGIN: owner.origin,
              FERAE_SESSION: owner.cookie.replace(/^ferae_session=/, ''),
              FERAE_MODEL_VERSION: model.id,
              WORKBENCH_MODEL_URL: url.href,
              WORKBENCH_MODEL: process.env.WORKBENCH_MODEL,
            },
          },
        );
        const study = JSON.parse(stdout.trim().split('\n').at(-1)!);
        assert.equal(study.model_id, model.id);
        assert.equal(study.mass_kg, 2.7);
        assert.equal((await client.version(study.report_id)).kind, 'markdown');
        assert.equal(await count(), 8);
      },
    );
  },
);
