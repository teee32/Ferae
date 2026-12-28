// Opt-in compatibility test with feat/linux-research-execution's unmodified local worker.
// The only command below is fixed test code. Run outside the production application.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

export async function linuxFixture(base, user, project) {
  const environment = randomUUID();
  const manifest = { schema: 1, mode: 'workspace', modules: [] };
  const binding = { user_id: user, project_id: project };
  function invoke(op, task, fields = {}) {
    return new Promise((resolve, reject) => {
      const child = execFile(
        'python3',
        ['-I', process.env.FERAE_EXECUTION_WORKER],
        { timeout: 15000 },
        (error, stdout) => {
          if (error) return reject(error);
          try {
            const result = JSON.parse(stdout);
            if (result.error) throw Error('Linux worker rejected ' + op);
            resolve(result);
          } catch (error) {
            reject(error);
          }
        },
      );
      child.stdin.end(JSON.stringify({ base, id: environment, op, task, ...fields }));
    });
  }
  await invoke('attach');
  const setup = randomUUID();
  await invoke('apply', setup, { spec: { kind: 'apply', manifest } });
  let state = 'running';
  for (let i = 0; i < 200 && state === 'running'; i++) {
    await delay(200);
    state = (await invoke('status', setup)).state;
  }
  assert.equal(state, 'succeeded', 'local Linux workspace initialization');
  let submissions = 0;
  function check(handle) {
    assert.equal(handle.user_id, user);
    assert.equal(handle.project_id, project);
  }
  return {
    tool: 'local-copy',
    version: '1',
    environment,
    binding,
    enabled: () => true,
    idempotent: true,
    async submit(handle) {
      check(handle);
      submissions++;
      const input = [];
      for await (const bytes of handle.read(handle.input.input_version_ids[0])) input.push(bytes);
      const spec = {
        kind: 'submit',
        manifest,
        command: 'cat input.csv >> result.csv',
        files: { 'input.csv': Buffer.concat(input).toString() },
      };
      const result = await invoke('submit', handle.run_id, { spec });
      assert.equal(result.state, 'running');
      // Lost acknowledgement. Reconcile by the backend UUID even without a returned handle.
      throw new Error('test lost acknowledgement');
    },
    async lookup(handle) {
      check(handle);
      assert.equal(submissions, 1);
      const result = await invoke('status', handle.run_id);
      if (result.state === 'running') return { status: 'running' };
      if (result.state !== 'succeeded') return { status: 'failed' };
      const file = await invoke('fetch', handle.run_id, { name: 'result.csv' });
      const bytes = Buffer.from(file.content, 'base64');
      return {
        status: 'succeeded',
        external_id: handle.run_id,
        tool_calls: submissions,
        content: { byte_size: bytes.length, sha256: file.sha256 },
        bytes: (async function* () {
          yield bytes;
        })(),
      };
    },
    async cancel(handle) {
      check(handle);
      await invoke('cancel', handle.run_id);
    },
  };
}
