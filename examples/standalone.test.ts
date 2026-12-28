import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { clientOrigin, credential, externalSettings, outputName, setting, trustedSession } from './lib/settings.mjs';
import { selectedProject } from './project-session.js';
import { beamProvider } from './lib/beam-provider.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = (args: string[], env: NodeJS.ProcessEnv, cwd = root) => promisify(execFile)(process.execPath, args, {
  cwd, env: { PATH: process.env.PATH, ...env }, timeout: 15_000,
});
const externalToken = () => 'vrc_' + randomBytes(32).toString('base64url');

test('modern settings, file credentials, exact origin and alias conflicts', async t => {
  assert.equal(setting('PROJECT', { FERAE_PROJECT: '', VIBE_PROJECT: 'old' }), '');
  assert.equal(selectedProject({ VIBE_PROJECT_ID: 'old' }), 'old');
  assert.throws(() => selectedProject({ VIBE_PROJECT_ID: 'old', FERAE_PROJECT: 'new' }));
  assert.equal(outputName('WORKFLOW_RUN', { VIBE_ORIGIN: 'old' }), 'VIBE_WORKFLOW_RUN');
  assert.equal(outputName('WORKFLOW_RUN', { FERAE_ORIGIN: 'new' }), 'FERAE_WORKFLOW_RUN');
  for (const value of ['http://localhost:7777', 'http://[::1]', 'https://example.org']) assert.equal(clientOrigin(value), value);
  for (const value of ['http://example.org', 'https://user@example.org', 'https://example.org/', 'https://example.org?q=1'])
    assert.throws(() => clientOrigin(value));
  for (const url of ['http://example.org/v1', 'https://u@example.org/v1', 'https://example.org/v1?key=bad'])
    assert.throws(() => beamProvider(url, 'fixture'));
  const path = await mkdtemp(join(tmpdir(), 'ferae-credentials-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const file = join(path, 'secret');
  const fresh = randomUUID();
  const env = { VIBE_SESSION: randomUUID(), FERAE_SESSION: randomUUID(), FERAE_SESSION_FILE: file };
  assert.throws(() => credential('SESSION', env), /Cannot read FERAE_SESSION_FILE/);
  await writeFile(file, fresh + '\n', { mode: 0o600 });
  assert.equal(credential('SESSION', env), fresh);
  assert.equal(credential('SESSION', { VIBE_SESSION_FILE: file, FERAE_SESSION: '' }), '');
  assert.throws(() => trustedSession({ FERAE_ORIGIN: 'https://example.org', FERAE_SESSION: fresh + ';other=x' }));
  assert.throws(() => externalSettings({ VIBE_ORIGIN: 'https://example.org', VIBE_EXTERNAL_TOKEN: fresh }));
});

test('trusted session, delegated token and model key stay on separate HTTP requests', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'ferae-clients-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const session = randomUUID();
  const id = randomUUID();
  const project = randomUUID();
  const external = externalToken();
  const key = randomUUID();
  const userOrigin = 'https://app.example.org';
  const sessionFile = join(folder, 'session');
  await writeFile(sessionFile, session + '\n', { mode: 0o600 });
  const seen: string[] = [];
  let fail = false;
  let modelEcho = false;
  const app = createServer(async (req, res) => {
    const path = req.url!;
    seen.push(path);
    const { origin, authorization, cookie } = req.headers;
    const bytes: Buffer[] = [];
    for await (const chunk of req) bytes.push(chunk);
    const payload = Buffer.concat(bytes).toString();
    const send = (data: object) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    if (path === '/api/v1/external/call') {
      fail ||= !!cookie || authorization !== 'Bearer ' + external || !payload.includes('list_tools');
      return send({ result: { items: [], output_kinds: [], client_requires_approval: true } });
    }
    if (path === '/model/chat/completions') {
      fail ||= !!cookie || authorization !== 'Bearer ' + key || payload.includes(project) || payload.includes(session);
      return send({ choices: [{ message: { content: modelEcho ? key : 'test transport' } }] });
    }
    fail ||= origin !== userOrigin || !!authorization || cookie !== 'ferae_session=' + session;
    if (path === '/api/v1/run-tools') return send({ items: [] });
    if (path === '/api/v1/projects/' + project + '/external-clients') {
      fail ||= !payload.includes('plot_csv') || !payload.includes(id);
      return send({ client: { id: randomUUID(), expires_at: new Date().toISOString() }, token: external });
    }
    if (path === '/api/v1/runs/' + id) return res.writeHead(307, { location: '/unexpected' }).end();
    res.writeHead(404).end();
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => new Promise<void>(resolve => app.close(() => resolve())));
  const address = app.address();
  assert(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  const env = { FERAE_ORIGIN: origin, FERAE_PUBLIC_ORIGIN: userOrigin, FERAE_SESSION_FILE: sessionFile,
    VIBE_ORIGIN: 'https://unused.invalid', VIBE_SESSION: randomUUID() };
  const checkOutput = ({ stdout, stderr }: { stdout: string; stderr: string }) => {
    for (const secret of [session, external, key]) assert.equal((stdout + stderr).includes(secret), false);
  };
  const work = ['scripts/work-client.mjs'];
  checkOutput(await cli([...work, 'tools'], env));
  checkOutput(await cli([...work, 'tools'], { VIBE_ORIGIN: origin, VIBE_PUBLIC_ORIGIN: userOrigin, VIBE_SESSION: session }));
  await assert.rejects(cli([...work, 'status', id], env));
  const issuer = await cli(['--import', import.meta.resolve('tsx'), join(root, 'examples/external-agents/authorize.ts')], {
    ...env, FERAE_PROJECT: project, FERAE_INPUT_VERSION: id,
  }, folder);
  checkOutput(issuer);
  const file = join(folder, JSON.parse(issuer.stdout).token_file);
  assert.equal((await readFile(file, 'utf8')) === external, true);
  assert.equal((await stat(file)).mode & 0o077, 0);
  checkOutput(await cli(['--import', 'tsx', 'examples/linux-agent/run.ts', 'list'], {
    FERAE_ORIGIN: origin, FERAE_EXTERNAL_TOKEN_FILE: file,
  }));
  const model = beamProvider(origin + '/model', 'fixture', key);
  const signal = AbortSignal.timeout(5000);
  assert.equal((await model.decide([], [], signal)).text, 'test transport');
  modelEcho = true;
  await assert.rejects(model.decide([], [], signal), { message: 'Model request failed or returned invalid output' });
  assert.equal(fail, false);
  assert.deepEqual(seen, [
    '/api/v1/run-tools', '/api/v1/run-tools', '/api/v1/runs/' + id,
    '/api/v1/projects/' + project + '/external-clients', '/api/v1/external/call',
    '/model/chat/completions', '/model/chat/completions',
  ]);
});
