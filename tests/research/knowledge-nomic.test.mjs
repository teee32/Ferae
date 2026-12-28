// Optional local model acceptance. No model downloads or application dependencies.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { capabilityProject } from '../contracts/capability-project.mjs';

const gguf = process.env.FERAE_NOMIC_GGUF;
const skip = process.env.FERAE_INTEGRATION_TESTS !== '1' || !gguf;

test('a real embedding retrieves an approved procedure without overlapping search terms', { skip }, async t => {
  const { db, workspace, owner, outsider, project, api } = await capabilityProject(t);
  const require = createRequire(resolve('work/inference/package.json'));
  const { getLlama } = await import(pathToFileURL(require.resolve('node-llama-cpp')).href);
  const llama = await getLlama({ gpu: false, build: 'never' });
  const model = await llama.loadModel({ modelPath: resolve(gguf) });
  const context = await model.createEmbeddingContext({ contextSize: 512, threads: 2 });
  let calls = 0;
  // Nomic v1.5 distinguishes document and query prefixes. The public client
  // sends one title/newline/body for indexing and a single-line question here.
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/embeddings');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { input } = JSON.parse(Buffer.concat(chunks));
      assert.equal(input.length, 1);
      const prefix = input[0].includes('\n') ? 'search_document: ' : 'search_query: ';
      const { vector } = await context.getEmbeddingFor(prefix + input[0]);
      calls++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ index: 0, embedding: vector }] }));
    } catch (error) {
      t.diagnostic(error.message);
      res.writeHead(400).end();
    }
  }).listen(0, '127.0.0.1');
  const previous = process.env.MODEL_ALLOWED_ORIGINS;
  t.after(async () => {
    if (previous === undefined) delete process.env.MODEL_ALLOWED_ORIGINS;
    else process.env.MODEL_ALLOWED_ORIGINS = previous;
    server.close();
    await context.dispose();
    await model.dispose();
    await llama.dispose();
  });
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  process.env.MODEL_ALLOWED_ORIGINS = origin;
  const vault = randomUUID(), provider_id = randomUUID(), revision = randomUUID();
  await db.query("INSERT INTO vaults(id,workspace_id,owner_id,name,scope) VALUES($1,$2,$3,'Nomic','personal')",
    [vault, workspace, owner.id]);
  await db.query("INSERT INTO provider_profiles(id,workspace_id,owner_id,vault_id,name,scope) VALUES($1,$2,$3,$4,'Nomic','personal')",
    [provider_id, workspace, owner.id, vault]);
  await db.query(`INSERT INTO provider_revisions(id,provider_id,protocol,base_url,model,purpose,secret)
    VALUES($1,$2,'openai',$3,'nomic-embed-text-v1.5','embedding','{}')`, [revision, provider_id, origin + '/v1']);
  await db.query('UPDATE provider_profiles SET current_revision_id=$2 WHERE id=$1', [provider_id, revision]);
  const grant = await api(owner, '/providers/' + provider_id + '/grants', { mode: 'temporary', api_key: 'loopback' }, 201);
  const base = '/projects/' + project + '/knowledge';
  const path = row => base + '/' + row.entry_id;
  async function index(title, content) {
    const row = await api(owner, base, { title, content });
    await api(owner, path(row) + '/review', { action: 'approve', expected_version: row.version });
    const index = await api(owner, path(row) + '/index', { provider_id, version: row.version });
    assert.equal(index.dimensions, 768);
    return row;
  }
  const thermal = await index('Thermal management', 'Dissipate heat from the processor with a fan and copper fins.');
  const structure = await index('Beam analysis', 'Measure tip displacement under a static bending load.');
  const q = 'CPU overheating prevention';
  const query = { provider_id, q, mode: 'semantic' };
  const search = base + '/search';
  assert.deepEqual((await api(owner, search, { q })).items, []);
  await api(outsider, search, query, 404);
  assert.equal(calls, 2);
  const { items } = await api(owner, search, query);
  assert.deepEqual(items.map(row => row.entry_id), [thermal.entry_id, structure.entry_id]);
  assert.ok(items[0].score > items[1].score);
  t.diagnostic('Cosine similarities ' + items.map(row => row.score.toFixed(4)).join(', '));
  await t.test('an explicitly selected semantic result is consumed without another provider call', async () => {
    const { startResearchWorker } = await import('../../server/research/worker.ts');
    const graphs = '/projects/' + project + '/visual-workflows';
    const diagram = await api(owner, graphs, {
      name: 'Heat evidence', visual: {
        nodes: [
          { id: 'n1', x: 0, y: 0, op: { kind: 'knowledge', limit: 1 } },
          { id: 'n2', x: 240, y: 0, op: { kind: 'report' } },
        ],
        edges: [{ source: 'n1', target: 'n2' }], concurrency: 1,
      },
    }, 201);
    const pins = items.map(({ entry_id, version, content_hash }) => ({ entry_id, version, content_hash }));
    const launch = (chosen, status) => api(owner, graphs + '/runs', {
      template_id: diagram.id, version: 1,
      bindings: [{ node: 'n1', kind: 'knowledge', q, selection: { method: 'semantic', pins: chosen } }],
    }, status, { 'idempotency-key': randomUUID() });
    await launch(pins, 400);
    const one = pins.slice(0, 1);
    const stop = await startResearchWorker();
    try {
      const task = await launch(one, 202);
      const url = '/jobs/' + task.id;
      const signal = AbortSignal.timeout(20_000);
      for (;;) {
        const job = await api(owner, url);
        if (job.status === 'succeeded') break;
        assert.ok(['queued', 'running'].includes(job.status), job.error_code);
        await delay(100, undefined, { signal });
      }
      const steps = (await api(owner, url + '/steps')).items;
      assert.deepEqual(steps.find(s => s.pins.node === 'n1').output.references, one);
      assert.ok(!JSON.stringify(steps).includes(items[0].content));
      assert.equal(calls, 3);
    } finally {
      await stop();
    }
  });
  await api(owner, path(thermal) + '/review', { action: 'archive', expected_version: thermal.version });
  const after = await api(owner, search, query);
  assert.deepEqual(after.items.map(row => row.entry_id), [structure.entry_id]);
  await api(owner, '/grants/' + grant.id, undefined, 200, {}, 'DELETE');
  await api(owner, search, query, 409);
  assert.equal(calls, 4);
});
