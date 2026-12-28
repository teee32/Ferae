// Local protocol peer, never a production provider or measured model run.
// The service, WebAuthn ceremonies, indexes, tools and result bytes are real.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { zipSync } from 'fflate';

async function listen(cleanup, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.defer(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return server.address().port;
}

export async function availablePort() {
  const cleanup = new AsyncDisposableStack();
  try { return await listen(cleanup); }
  finally { await cleanup.disposeAsync(); }
}

export async function protocolPeer(cleanup, scenario) {
  const token = randomBytes(32).toString('hex');
  const calls = [];
  const model = 'ferae-protocol-fixture';
  const metrics = { prompt: 0, generated: 0 };
  const port = await listen(cleanup, async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions' ||
        request.headers.authorization !== 'Bearer ' + token) return response.writeHead(403).end();
    try {
      const input = [];
      for await (const chunk of request) input.push(chunk);
      const wire = JSON.parse(Buffer.concat(input));
      const { agents } = JSON.parse(wire.messages[1].content);
      assert.equal(wire.model, model);
      const plan = scenario === 'graph'
        ? { tasks: agents.map(({ key, goal, depends_on = [], share_from = [] }) =>
          ({ key, goal, depends_on, share_from })) }
        : { roles: scenario === 'correct' ? ['a2', 'a4', 'a6'] : scenario === 'append' ? ['a4'] : ['a5'] };
      metrics.prompt = 310;
      metrics.generated = 45;
      const output = Buffer.from(JSON.stringify({
        id: 'protocol-fixture', object: 'chat.completion', model,
        choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(plan) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: metrics.prompt, completion_tokens: metrics.generated,
          total_tokens: metrics.prompt + metrics.generated },
        timings: { cache_n: 0, prompt_n: metrics.prompt, predicted_n: metrics.generated },
      }));
      calls.push({ request: input, response: [output] });
      response.writeHead(200, { 'content-type': 'application/json' }).end(output);
    } catch { response.writeHead(400).end(); }
  });
  return { origin: 'http://127.0.0.1:' + port, token, model, calls, counters: async () => ({ ...metrics }) };
}

export async function configureCatalog(data) {
  // Optional, operator-supplied mirror of the original brand skill, pinned
  // to the exact archive. Never fetch it or silently replace a bad mirror.
  const mirror = process.env.FERAE_TEST_BRAND_ARCHIVE;
  const skill = name => Buffer.from('---\nname: ' + name + '\ndescription: Example review\n---\nReview the title.\n');
  const zip = mirror ? await readFile(mirror) : zipSync({
    'skills/brand-guidelines/SKILL.md': skill('brand-guidelines'),
    'skills/other/SKILL.md': skill('other'),
  });
  const sha256 = createHash('sha256').update(zip).digest('hex');
  if (mirror) assert.equal(sha256, 'c1e62c21caa10bc8fdc78b136cb9af9eb08aadc6451955f3cdc2b646fb905cd0');
  const catalog = join(data, 'catalog.json');
  await writeFile(join(data, 'brand.zip'), zip, { flag: 'wx' });
  await writeFile(catalog, JSON.stringify({ schema_version: 1, sources: [{
    version: mirror ? '719bc4d770751e89b8937629f83a2f87bcdef070' : '1',
    ecosystem: 'agent-skill', id: 'brand', title: 'Brand', source: 'local',
    path: 'brand.zip', entry: 'skill:skills/brand-guidelines', sha256,
  }] }), { flag: 'wx' });
  return catalog;
}

export async function startSource(env, cleanup) {
  // This test file runs alone in a fresh Node test process. Set its disposable
  // database before importing any service module or opening the worker pool.
  Object.assign(process.env, env, { NODE_ENV: 'test' });
  for (const name of ['DATABASE_URL', 'MASTER_KEY', 'BOOTSTRAP_TOKEN', 'DATA_DIR']) delete process.env[name + '_FILE'];
  const { closeDb, migrate } = await import('../../server/db.ts');
  cleanup.defer(closeDb);
  const { createApp } = await import('../../server/app.ts');
  const { projectExecutors } = await import('../../server/handoff/domains.ts');
  const { startResearchWorker } = await import('../../server/research/worker.ts');
  const { closeProcessingWorker } = await import('../../server/processing/client.ts');
  await migrate();
  const executors = projectExecutors();
  cleanup.defer(closeProcessingWorker);
  const app = await createApp({ logger: false, executors, agentWorker: true, executorWorker: true });
  cleanup.defer(() => app.close());
  cleanup.defer(await startResearchWorker(executors));
  const origin = await app.listen({ host: env.HOST, port: Number(env.PORT) });
  assert.equal((await fetch(origin + '/health')).status, 200);
  assert.equal((await fetch(origin + '/')).status, 404);
}

export function browserProject(page, project) {
  const sdk = (operation, ...args) => page.evaluate(async ({ projectId, operation, args }) => {
    const project = window.ferae.project(projectId);
    const service = operation.startsWith('agents.') ? project.agents : project;
    const result = await service[operation.split('.').at(-1)](...args);
    return operation === 'download' ? Array.from(new Uint8Array(result)) : result;
  }, { projectId: project, operation, args });
  return {
    save: (...args) => sdk('save', ...args), commit: (...args) => sdk('commit', ...args),
    version: id => sdk('version', id), download: id => sdk('download', id),
    agents: {
      show: id => sdk('agents.show', id), history: (...args) => sdk('agents.history', ...args),
      list: () => sdk('agents.list'),
      steps: (id, run) => sdk('agents.steps', id, run),
    },
  };
}

export function browserAPI(page) {
  return async (path, method = 'GET', value, status = 200) => {
    const upload = value instanceof FormData;
    if (upload) {
      const file = value.get('file');
      value = { project_id: value.get('project_id'), name: file.name, type: file.type, bytes: Array.from(new Uint8Array(await file.arrayBuffer())) };
    }
    const { code, result } = await page.evaluate(async ({ path, method, value, upload }) => {
      let body;
      if (upload) {
        body = new FormData();
        body.set('project_id', value.project_id);
        body.set('file', new File([new Uint8Array(value.bytes)], value.name, { type: value.type }));
      } else if (value !== undefined) body = JSON.stringify(value);
      try {
        const response = await window.ferae.request('/api/v1/' + path,
          { method, body, headers: !upload && body ? { 'content-type': 'application/json' } : undefined });
        return { code: response.status, result: await response.json() };
      } catch (error) {
        if (typeof error.status !== 'number') throw error;
        return { code: error.status, result: { error: { code: error.code } } };
      }
    }, { path, method, value, upload });
    assert.equal(code, status, method + ' ' + path);
    return result;
  };
}
