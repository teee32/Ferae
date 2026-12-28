import assert from 'node:assert/strict';
import { connect, type Run } from '../../domain-sdk/client.js';
import { agentCalls } from '../../domain-sdk/harness.js';
import { clientOrigin, credential, setting } from '../lib/settings.mjs';

const succeeded = (run: Run) => {
  assert.equal(run.status, 'succeeded', run.reason);
  return run;
};

type Host = { origin: string; token: string; space: string; model?: string };

/** A pure HTTP consumer of a preconfigured Workbench workspace. */
export async function exercise({ origin, token, space, model }: Host) {
  const api = clientOrigin(origin) + '/api/v1';
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(space)) throw Error('Select a workspace UUID');
  if (!/^\S{24,512}$/.test(token)) throw Error('Provide a dedicated Workbench token');
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  async function createSession(title: string): Promise<string> {
    const response = await fetch(api + '/workspaces/' + space + '/sessions', {
      method: 'POST', headers, body: JSON.stringify({ title }), redirect: 'error',
    });
    if (!response.ok) throw Error('Session setup failed, HTTP ' + response.status);
    return (await response.json()).id;
  }
  const session = await createSession('Experiment');
  const sdk = connect({ api, headers, space, session });
  const calls = agentCalls(sdk);
  const specimen = await sdk.save({
    name: 'specimen.json', media: 'application/json', encoding: 'utf8', base: null,
    content: JSON.stringify({ areaMm2: 3, material: '6061' }),
  });

  // B. One program invocation. No agent decisions or model required.
  const direct = succeeded(await calls.tool('axial_stress', [specimen.id], { forceN: 90 }));
  assert.equal(direct.models, 0);
  assert.equal(direct.steps[0].summary, '30 MPa');

  // D/E. The application exposes only a version selector and applied load.
  // The trusted template accepts a strict subset of the direct tool parameters.
  const measure = calls.preset({
    template: 'measure', tools: ['axial_stress'], goal: '分析试样', budget: { calls: 2, models: 0 },
  });
  const first = succeeded(await measure([specimen.id], { forceN: 100 }));
  assert.deepEqual(first.steps.map((step) => step.validation), ['failed', 'passed']);
  const firstReport = await sdk.artifact(first.id, 1);
  assert(firstReport.text.includes('33.33333333 MPa'));
  const edited = await sdk.commit(specimen, JSON.stringify({ areaMm2: 4, material: '6061' }));
  const second = succeeded(await measure([edited.id], { forceN: 100 }));
  const nextReport = await sdk.artifact(second.id, 1);
  assert(nextReport.text.includes('25 MPa'));
  assert.equal(nextReport.parent, firstReport.id);
  assert.deepEqual(nextReport.sources, [edited.id]);
  assert.equal((await sdk.read(firstReport)).text, firstReport.text);
  const denied = await measure([edited.id], { forceN: 260 });
  assert.equal(denied.reason, 'validation_failed');
  assert.equal((await sdk.project()).heads['report.md'], nextReport.id);

  const engineering = {
    direct: direct.answer, first: first.answer, second: second.answer, denied: denied.reason,
    programRuns: [direct, first, second].flatMap((run) => run.steps.flatMap((s) => s.runs)).length,
  };
  if (!model) return { engineering, model: null };

  // A. A single model request, no tools, files, workflow or team.
  const answer = await calls.ask('What is 6 plus 7? Reply with the number only.');

  // C. The ordinary agent may open only the selected revision.
  const original = await sdk.save({
    name: 'chapter.md', media: 'text/markdown', encoding: 'utf8', base: null,
    content: 'The train departs at platform 11.',
  });
  const revised = await sdk.commit(original, 'The train departs at platform 35.');
  const question = 'Read chapter.md. What is the platform number? Answer with the number only.';
  const read = succeeded(await calls.agent(question, {
    tools: ['read_text', 'check_javascript'], inputs: [revised.id],
  }));
  assert.deepEqual(read.steps[0].inputs, [revised.id]);

  // F. A second role works in a fresh session with the old version. The
  // caller joins actual observations and may instead delegate via its host.
  const review = await createSession('Independent review');
  const reviewer = agentCalls(connect({ api, headers, space, session: review }));
  const old = succeeded(await reviewer.agent(question, { tools: ['read_text'], inputs: [original.id] }));
  assert.deepEqual(old.steps[0].inputs, [original.id]);
  return {
    engineering,
    model: { provider: model, answer, reviewed: [old.answer, read.answer], turns: old.models + read.models + 1 },
  };
}

export function remote() {
  const token = credential('WORKBENCH_TOKEN');
  const space = setting('WORKBENCH_SPACE');
  const origin = setting('WORKBENCH_ORIGIN');
  if (!token || !space || !origin) {
    throw Error('Set FERAE_WORKBENCH_TOKEN_FILE, FERAE_WORKBENCH_SPACE and FERAE_WORKBENCH_ORIGIN');
  }
  return exercise({ token, space, origin, model: setting('WORKBENCH_MODEL') });
}

export function logResults(result: Awaited<ReturnType<typeof exercise>>) {
  console.log(result.engineering);
  if (result.model) console.log(result.model);
  else console.log('No model configured. Model and agent examples were not run.');
}
