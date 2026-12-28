// Explicit benchmark on a disposable database. Keep this out of the CI glob.
// The application receives injected authenticated requests, the MCP client
// connects over real loopback TLS to a single-tool test server.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fixture } from '../domain/database.js';
import { mcpFixture } from './mcp-fixture.js';
import { client } from '../agents/platform-client.js';
import { createCatalog } from './platform-marketplace-catalog.mjs';

const smoke = process.env.FERAE_CATALOG_SMOKE === '1';
const round = value => Math.round(value * 1000) / 1000;
test('catalog, repeated import and isolated HTTPS MCP discovery', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-catalog-perf-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.DATA_DIR = join(root, 'data');
  const { db, owner, app } = await fixture(t);
  const { request } = client(app, owner);
  const file = await createCatalog(join(root, 'catalog'), { budget: true });
  process.env.FERAE_PLUGIN_CATALOG_FILE = file;
  const { sources } = JSON.parse(await readFile(file, 'utf8'));
  const { sha256 } = sources.find(s => s.id === 'report');

  const measure = async (operation, run) => {
    if (smoke) return run();
    for (let i = 0; i < 3; i++) await run();
    const latencies = [], failures = [];
    const cpu = process.cpuUsage();
    let rss = process.memoryUsage.rss();
    const started = performance.now();
    for (let n = 0; n < 50; n++) {
      const begin = performance.now();
      try { await run(); latencies.push(performance.now() - begin); }
      catch (error) { failures.push(error); }
      rss = Math.max(rss, process.memoryUsage.rss());
    }
    const elapsed = performance.now() - started;
    const { user, system } = process.cpuUsage(cpu);
    const samples = latencies.map(round);
    const ordered = [...samples].sort((a, b) => a - b);
    const percentile = q => ordered.length ? ordered[Math.ceil(ordered.length * q) - 1] : null;
    const n = latencies.length + failures.length;
    t.diagnostic(JSON.stringify({ operation, n, failures: failures.length, failure_rate: failures.length / n,
      p50_ms: percentile(0.50), p95_ms: percentile(0.95), elapsed_ms: round(elapsed), samples,
      process_cpu_ms: round((user + system) / 1000), max_sampled_rss_bytes: rss, pool_connections: db.totalCount }));
    if (failures.length) throw failures[0];
  };

  const list = count => async () => assert.equal((await request('GET', 'plugin-catalog')).items.length, count);
  await measure('catalog_list_4', list(4));
  await measure('catalog_preview_report_repeat', async () => {
    const result = await request('POST', 'plugin-catalog/report/preview', { sha256 }, 201);
    assert.equal(result.source.sha256, sha256);
    assert.equal(result.model.execution.tools[0].name, 'generate_report');
  });
  assert.equal((await db.query('SELECT count(*)::int AS n FROM plugin_packages')).rows[0].n, 1);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM plugin_installations')).rows[0].n, 0);
  const expanded = Array.from({ length: 256 }, (_, i) => ({ ...sources[i % sources.length], id: 'mirror-' + i }));
  await writeFile(file, JSON.stringify({ schema_version: 1, sources: expanded }));
  await measure('catalog_list_256', list(256));

  const endpoint = await mcpFixture(t);
  process.env.TOOL_ALLOWED_ORIGINS = endpoint.origin;
  process.env.TOOL_ALLOWED_PRIVATE_ORIGINS = endpoint.origin;
  const { discoverTools } = await import('../../server/plugins/mcp.js');
  await measure('https_mcp_discover_1', async () => {
    const tools = await discoverTools({ url: endpoint.url, headers: {} }, AbortSignal.timeout(30_000));
    assert.deepEqual(tools.map(tool => tool.name), ['search']);
  });
  assert.equal(endpoint.requests.filter(r => r.method === 'tools/list').length, smoke ? 1 : 53);
});
