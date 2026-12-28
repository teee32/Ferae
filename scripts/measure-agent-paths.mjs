#!/usr/bin/env node
// Run this same file from each checkout. No job worker, browser,
// network model or shared benchmark resources. The test fixture creates a
// private schema in a disposable *_test DB and drops it on completion.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const load = (path) => import(pathToFileURL(resolve(path)).href);
const requireHere = createRequire(resolve('package.json'));
const pg = requireHere('pg');
const { z } = requireHere('zod');
const warmup = 3;
const samples = 20;
const results = {};

test('legacy project reads, task admission and two standalone invocations', async (t) => {
  if (process.env.FERAE_INTEGRATION_TESTS !== '1' || process.env.DATABASE_URL_FILE)
    throw Error('Use an isolated disposable *_test database');
  const { fixture } = await load('tests/domain/database.ts');
  const { owner, app, db, workspace } = await fixture(t);
  const { submitRun } = await load('server/runs/store.ts');
  const { connectReading } = await load('domain-sdk/reading.ts');
  const { projectExecutors } = await load('server/handoff/domains.ts');
  const executors = projectExecutors();
  const project_id = randomUUID();
  const actor = (await db.query("SELECT * FROM users WHERE workspace_id=$1 AND role='owner'", [workspace]))
    .rows[0];
  await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES ($1,$2,$3,'Sample')", [
    project_id,
    workspace,
    actor.id,
  ]);
  const api = (await app.listen({ host: '127.0.0.1', port: 0 })) + '/api/v1';
  const client = connectReading({ api, project_id, headers: owner });
  const csv = 'x,y\n1,2\n3,5';
  const file = await client.save({ kind: 'csv' }, csv);
  const input = {
    tool: 'plot_csv',
    version: '1',
    environment: 'local',
    project_id,
    kind: 'svg',
    input_version_ids: [file.id],
  };
  // The upload and PDF timers share the pool. Count only SQL issued by
  // the current request and its continuations, including authentication.
  const counters = new AsyncLocalStorage();
  const original = pg.Client.prototype.query;
  pg.Client.prototype.query = function (...args) {
    const counter = counters.getStore();
    if (counter) counter.queries++;
    return original.apply(this, args);
  };
  t.after(() => {
    pg.Client.prototype.query = original;
  });
  async function measure(label, run) {
    const times = [],
      counts = [];
    for (let i = -warmup; i < samples; i++) {
      const counter = { queries: 0 };
      const start = performance.now();
      await counters.run(counter, run);
      if (i >= 0) {
        times.push(performance.now() - start);
        counts.push(counter.queries);
      }
    }
    const percentile = (xs, p) => xs.toSorted((a, b) => a - b)[Math.ceil(p * xs.length) - 1];
    results[label] = {
      median_ms: Number(percentile(times, 0.5).toFixed(3)),
      p95_ms: Number(percentile(times, 0.95).toFixed(3)),
      sql: [...new Set(counts)],
    };
  }
  async function get(path) {
    const response = await app.inject({ method: 'GET', url: '/api/v1' + path, headers: owner });
    assert.equal(response.statusCode, 200);
    return response;
  }
  await measure('recent', async () => assert.deepEqual((await get('/reading/recent')).json().items, []));
  await measure('project', async () => assert.equal((await get('/projects/' + project_id)).json().id, project_id));
  await measure('download', async () => {
    const path = '/artifact-versions/' + file.id;
    assert.equal((await get(path)).json().project_id, project_id);
    assert.equal((await get(path + '/content')).body, csv);
  });
  // Admission only, below the unchanged 32 job quota. No consumer running.
  await measure('submitRun', async () =>
    assert.equal((await submitRun(actor, input, randomUUID(), executors)).status, 'queued'),
  );
  for (const key of ['recent', 'project', 'download', 'submitRun']) {
    assert.ok(Math.min(...results[key].sql) > 0, 'Missing SQL measurement');
    assert.equal(results[key].sql.length, 1, 'SQL count varied in ' + key);
  }

  const { Engine } = await load('server/workbench/engine.ts');
  const { Store } = await load('server/workbench/store.ts');
  const { LocalEnvironment } = await load('server/workbench/environment.ts');
  const { sequence, tool } = await load('server/workbench/sdk.ts');
  const sample = tool({
    name: 'length_test',
    description: 'count selected bytes',
    reads: ['sample.txt'],
    writes: [],
    schema: z.strictObject({}),
    async run(ctx) {
      return { summary: String(ctx.read('sample.txt').length), files: [], validation: 'passed' };
    },
  });
  let turns = 0;
  const engine = new Engine({
    extensions: [
      { id: 'count', tools: [sample], templates: [sequence('length_test', sample.description, sample.name)] },
    ],
    environments: ['local'],
    host: new LocalEnvironment(),
    provider: {
      id: 'test-model',
      generate: async () => {
        turns++;
        return 'ok';
      },
      decide: async () => {
        turns++;
        return { text: 'ok', calls: [] };
      },
    },
  });
  const store = new Store(':memory:');
  t.after(async () => {
    await engine.close();
    store.db.close();
  });
  const project = store.open('demo', store.create('demo', 'demo').id);
  const session = project.session('demo').id;
  const saved = engine.edit(project, { name: 'sample.txt', media: 'text/plain', base: null, content: 'abc' });
  async function complete(template, inputs = [], tools = []) {
    const task = engine.submit(project, { session, template, goal: 'demo', inputs, tools });
    const signal = AbortSignal.timeout(5000);
    while (['running', 'queued'].includes(project.task(task.id).status)) await setImmediate(undefined, { signal });
    const result = project.task(task.id);
    assert.equal(result.status, 'succeeded', result.reason);
    return result;
  }
  await measure('oneModelTurn', async () =>
    assert.equal((await complete('agent', [saved.id], ['length_test'])).answer, 'ok'),
  );
  assert.equal(turns, warmup + samples);
  await measure('oneTool', async () =>
    assert.equal((await complete('length_test', [saved.id], ['length_test'])).steps[0].summary, '3'),
  );
  assert.equal(turns, warmup + samples);
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  console.log(JSON.stringify({ sha, samples, warmup, node: process.version, results }));
});
