// Fast contract checks with a recording host. No network, SSH or database.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { sampleBeam } from '../../domain-sdk/engineering.ts';
import { HttpError } from '../../server/errors.ts';
import { linuxBeamExecutor } from '../../server/external/linux-beam.ts';
import { digest } from '../../server/research/text.ts';

function recordingHost() {
  const binding = { user_id: randomUUID(), project_id: randomUUID() };
  const capabilities = { id: randomUUID(), runtime: 'workspace', connection: 'ssh', programs: ['python'] };
  const submissions = [];
  const host = {
    capabilities: async () => capabilities,
    submit: async (environment, spec) => submissions.push({ environment, spec }),
  };
  const executor = linuxBeamExecutor({
    binding, host, connection: 'ssh', runtime: 'workspace', environmentId: capabilities.id, enabled: () => true,
  });
  const handle = {
    ...binding, run_id: randomUUID(), external_id: null,
    authorize: async () => {}, signal: new AbortController().signal,
  };
  const id = randomUUID();
  function dispatch(data = sampleBeam) {
    const bytes = Buffer.from(JSON.stringify(data));
    const { tool, version, environment } = executor;
    return {
      ...handle, input: { tool, version, environment, kind: 'beam-result',
        project_id: binding.project_id, input_version_ids: [id] },
      describe: async () => ({ id, project_id: binding.project_id, kind: 'beam-model',
        sha256: digest(bytes), byte_size: bytes.length, sealed_at: new Date() }),
      async *read(pin) { assert.equal(pin, id); yield bytes; },
    };
  }
  return { dispatch, executor, handle, capabilities, submissions, host };
}

test('only the reviewed Python program and a single checked data file reach Linux', async () => {
  const { dispatch, executor, handle, submissions } = recordingHost();
  const request = dispatch();
  const invalid = { code: 'invalid_output' };
  await assert.rejects(executor.submit(dispatch({ ...sampleBeam, command: 'unexpected' })), invalid);
  await assert.rejects(executor.submit({ ...request, input: { ...request.input, kind: 'markdown' } }), invalid);
  await assert.rejects(executor.submit({ ...request, read: dispatch({ ...sampleBeam, width_mm: 42 }).read }), invalid);
  await assert.rejects(executor.submit({
    ...request, authorize: undefined, describe: () => assert.fail('do not read without authority'),
  }), { code: 'access_changed' });
  assert.equal(submissions.length, 0);
  assert.deepEqual(await executor.submit(request), { status: 'running', external_id: handle.run_id });
  assert.equal(submissions.length, 1);
  const [{ environment, spec }] = submissions;
  assert.equal(environment, request.input.environment);
  assert.equal(spec.id, handle.run_id);
  assert.equal(spec.program, 'python');
  assert.deepEqual(spec.args, ['-I', '-S', 'solver.py']);
  assert.deepEqual(Object.keys(spec.inputs).sort(), ['model.json', 'solver.py']);
  assert.equal(executor.version, '1-ssh-workspace-' + digest(spec.inputs['solver.py']));
  assert.deepEqual(JSON.parse(spec.inputs['model.json']), sampleBeam);
  assert.deepEqual(spec.outputs, ['model.json']);
});

test('identity, current authority and exact host capabilities are mandatory', async () => {
  const { dispatch, executor, handle, host, capabilities, submissions } = recordingHost();
  const denied = { code: 'access_changed' };
  await assert.rejects(executor.cancel({ ...handle, user_id: randomUUID() }), denied);
  await assert.rejects(executor.lookup({ ...handle, external_id: randomUUID() }), denied);
  await assert.rejects(executor.submit({ ...dispatch(), project_id: randomUUID() }), denied);
  for (const mismatch of [{ id: randomUUID() }, { programs: [] }, { runtime: 'vm' }, { connection: 'local' }]) {
    host.capabilities = async () => ({ ...capabilities, ...mismatch });
    await assert.rejects(executor.submit(dispatch()), denied);
  }
  const controller = new AbortController();
  host.capabilities = async () => { controller.abort(); return capabilities; };
  await assert.rejects(executor.submit({ ...dispatch(), signal: controller.signal }), { name: 'AbortError' });
  assert.equal(submissions.length, 0);
});

test('only an explicit missing-task response allows re-submission after a disconnect', async () => {
  const { executor, handle, host } = recordingHost();
  host.status = async () => { throw new HttpError(502, 'EXECUTION_UNAVAILABLE', 'offline'); };
  await assert.rejects(executor.lookup(handle), { code: 'EXECUTION_UNAVAILABLE' });
  host.status = async () => { throw new HttpError(404, 'environment_unknown', 'missing'); };
  await assert.rejects(executor.lookup(handle), { code: 'environment_unknown' });
  host.status = async () => { throw new HttpError(502, 'run_unknown', 'transport failure'); };
  await assert.rejects(executor.lookup(handle), { statusCode: 502 });
  host.status = async () => { throw new HttpError(404, 'run_unknown', 'missing'); };
  assert.deepEqual(await executor.lookup(handle), { status: 'missing' });
});
