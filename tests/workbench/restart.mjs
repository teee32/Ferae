// Optional black-box acceptance. Needs Node 24 and ngspice. No Reading, model
// provider, fixed port or pre-existing account. Only touches a temp directory.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

test(
  'restart, resume, lock replay, stale review, revoke and uninstall via HTTP',
  { timeout: 150000 },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'workbench-test-'));
    const accounts = join(home, 'accounts.json');
    const keys = { owner: randomUUID(), editor: randomUUID() };
    const lab = process.env.WORKBENCH_TEST_LAB === '1';
    const all = 'circuits,writing,environment,context';
    t.after(() => rm(home, { force: true, recursive: true }));
    await writeFile(accounts, JSON.stringify(keys), { mode: 0o600 });

    async function boot(extensions, installed, check) {
      const server = spawn(process.execPath, ['--import', 'tsx', 'start.ts'], {
        cwd: new URL('../../server/workbench/', import.meta.url),
        stdio: ['ignore', 'pipe', 'inherit'],
        env: {
          HOME: home,
          PATH: installed ? process.env.PATH : home,
          WORKBENCH_PORT: '0',
          WORKBENCH_HOME: home,
          WORKBENCH_EXTENSIONS: extensions,
          WORKBENCH_ACCOUNTS: accounts,
        },
      });
      const done = once(server, 'exit');
      const lines = createInterface({ input: server.stdout });
      const stop = () => server.kill('SIGKILL');
      t.signal.addEventListener('abort', stop, { once: true });
      try {
        const [address] = await once(lines, 'line', { signal: AbortSignal.timeout(15000) });
        assert.match(address, /^Agent Workbench http:\/\/127\.0\.0\.1:\d+$/);
        const api = address.split(' ').at(-1) + '/api/v1';
        async function request(path, body, actor = 'owner', status = 200) {
          const res = await fetch(api + path, {
            method: body ? 'POST' : 'GET',
            headers: {
              authorization: 'Bearer ' + keys[actor],
              ...(body ? { 'content-type': 'application/json' } : {}),
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(30000),
          });
          assert.equal(res.status, status, path);
          if (status === 200 && path.endsWith('/events')) return res;
          const bytes = Buffer.from(await res.arrayBuffer());
          for (const key of Object.values(keys)) assert(!bytes.includes(key));
          if (status === 200 && path.endsWith('/content')) return bytes;
          const value = JSON.parse(bytes.toString());
          if (status !== 200) t.diagnostic(path + ' → ' + status + ' ' + value.error);
          return value;
        }
        async function finish(path) {
          for (let i = 0; i < 500; i++) {
            const task = await request(path);
            if (!['queued', 'running'].includes(task.status)) return task;
            await delay(100);
          }
          assert.fail('task did not finish');
        }
        await check(request, finish);
      } finally {
        lines.close();
        server.kill('SIGTERM');
        const force = setTimeout(stop, 10000);
        const [code] = await done;
        clearTimeout(force);
        t.signal.removeEventListener('abort', stop);
        assert.equal(code, 0, 'expected a graceful shutdown');
      }
    }

    let root, session, run, first, link, chart;
    const retune = { template: 'retune', goal: '1 kHz', tools: ['retune_rc', 'simulate_rc'] };
    await boot(all, false, async (api, finish) => {
      assert(!(await api('/catalog')).templates.some((x) => x.name === 'retune'));
      root = '/workspaces/' + (await api('/workspaces', { title: 'Filter' })).id;
      session = (await api(root + '/sessions', { title: 'Test' })).id;
      const saved = await api(root + '/versions', {
        name: 'circuit.json',
        media: 'application/json',
        base: null,
        content: JSON.stringify({ targetHz: 1000, resistanceOhm: 15915.5, capacitanceNF: 22 }),
      });
      run = root + '/tasks/' + (await api(root + '/tasks', { session, ...retune, inputs: [saved.id] })).id;
      const task = await finish(run);
      assert.equal(task.reason, 'program_unavailable');
      assert.equal(task.steps.length, 1);
      first = task.steps[0];
      assert.deepEqual(first.inputs, [saved.id]);
      await api(run + '/resume', { confirmRetry: false }, 'owner', 400);
      t.diagnostic(run + ' failed without simulator, pinned ' + first.outputs[0]);
    });

    await boot(all, true, async (api, finish) => {
      assert(
        (await api('/catalog')).templates.some((x) => x.name === 'retune'),
        'install ngspice on PATH',
      );
      await api(run + '/resume', { confirmRetry: true });
      const result = await finish(run);
      assert.equal(result.status, 'succeeded');
      assert.equal(result.steps.length, 2);
      assert.deepEqual(result.steps[0], first);
      assert.deepEqual(result.steps[1].inputs, first.outputs);
      assert.equal(result.steps[1].validation, 'passed');
      const trace = await (await api(run + '/events')).text();
      assert.equal(
        trace
          .split('\n')
          .filter((line) => line.includes('"kind":"tool_started"') && line.includes('"tool":"retune_rc"'))
          .length,
        1,
      );
      t.diagnostic(run + ' reused the first step, ' + result.steps[1].summary);
      link = root + '/versions/' + result.pins['bode.svg'] + '/content';
      chart = await api(link);
      assert.match(chart.toString(), /-3\.0103 dB/);

      const tools = lab
        ? [
            { tool: 'jupyterlab', verify: 'version' },
            { tool: 'matplotlib', verify: 'render' },
          ]
        : [];
      tools.push({ tool: 'ngspice', verify: 'version' });
      async function verify(space, selected, content, cancel) {
        const saved = await api(space + '/versions', {
          name: 'environment.json',
          media: 'application/json',
          base: null,
          content,
        });
        const job = await api(space + '/tasks', {
          goal: 'Verify',
          session: selected,
          template: 'verify',
          tools: ['verify_environment'],
          inputs: [saved.id],
        });
        const path = space + '/tasks/' + job.id;
        if (cancel) {
          const events = await api(path + '/events');
          let text = '';
          for await (const chunk of events.body.pipeThrough(new TextDecoderStream())) {
            text += chunk;
            if (text.includes('"kind":"execution_submitted"')) break;
          }
          assert.match(text, /"kind":"execution_submitted"/);
          assert.equal((await api(path + '/cancel', {})).status, 'cancelled');
          assert(!(await api(space)).revisions.some((r) => r.task === job.id));
          t.diagnostic(path + ' cancelled after dispatch, no outputs');
          await api(path + '/resume', { confirmRetry: true });
        }
        const task = await finish(path);
        assert.equal(task.steps[0]?.validation, 'passed', task.steps[0]?.summary ?? task.reason);
        t.diagnostic(task.steps[0].summary);
        return api(space + '/versions/' + task.pins['environment.lock.json'] + '/content');
      }
      const lock = await verify(root, session, JSON.stringify({ format: 1, tools }), lab);
      const other = '/workspaces/' + (await api('/workspaces', { title: 'Reproduce' })).id;
      const next = (await api(other + '/sessions', { title: 'Another project' })).id;
      assert.deepEqual(await verify(other, next, lock.toString(), false), lock);
      t.diagnostic('Matching environment.lock.json ' + createHash('sha256').update(lock).digest('hex'));

      await api(root + '/access', { actor: 'editor', allow: true });
      const editor = (await api(root + '/sessions', { title: 'Editor' }, 'editor')).id;
      const chapter = { name: 'chapter.md', media: 'text/markdown' };
      const draft = await api(root + '/versions', { ...chapter, base: null, content: '保存稿。' }, 'editor');
      const job = await api(
        root + '/tasks',
        {
          session: editor,
          template: 'outline',
          goal: '续写',
          tools: ['outline_endings'],
          inputs: [draft.id],
        },
        'editor',
      );
      const path = root + '/tasks/' + job.id;
      const waiting = await finish(path);
      assert.equal(waiting.status, 'waiting');
      const edit = await api(root + '/versions', { ...chapter, base: draft.id, content: '我改过了。' });
      const stale = await api(path + '/review', { choice: waiting.steps[0].outputs[0] }, 'editor', 409);
      assert.equal(stale.error, 'version_conflict');
      assert.equal((await api(root)).heads[chapter.name], edit.id);
      await api(root + '/access', { actor: 'editor', allow: false });
      assert.equal((await finish(path)).reason, 'access_revoked');
      for (const resource of [link, path + '/events', root]) await api(resource, undefined, 'editor', 404);
      await api(root + '/sessions', { title: 'New' }, 'editor', 404);
    });

    await boot('writing,context', false, async (api) => {
      assert.deepEqual(await api(link), chart);
      const missing = await api(root + '/tasks', { ...retune, session, inputs: first.outputs }, 'owner', 409);
      assert.equal(missing.error, 'extension_unavailable');
      await api(link, undefined, 'editor', 404);
      t.diagnostic('Chart after uninstall ' + createHash('sha256').update(chart).digest('hex'));
    });
  },
);
