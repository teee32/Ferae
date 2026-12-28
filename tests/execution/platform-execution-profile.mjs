// Opt-in Linux executor microbenchmark. Use the pinned ZIP recreated by
// platform-execution-memory.mjs. No account, database, registry or model access.
import assert from 'node:assert/strict';
import memoryPins from '../fixtures/plugin-memory/artifacts.json' with { type: 'json' };
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { executePlugin } from '../../server/platform/execution/index.js';
import { inspectPackage } from '../../server/plugins/adapters.js';
import { unpackPlugin } from '../../server/plugins/archive.js';
import { digest } from '../../server/research/text.js';

const catalog = '81db469bfe6897e108345dcc105ac2e5d52cbef6975d361b87adb7a131f923f7';
const round = n => Number(n.toFixed(3));

function distribution(rows) {
  return Object.fromEntries(Object.keys(rows[0] ?? {}).map(key => {
    const values = rows.map(entry => entry[key]).sort((a, b) => a - b);
    const at = q => values[Math.ceil(values.length * q) - 1];
    return [key, { p50: at(.5), p95: at(.95), max: at(1) }];
  }));
}

// Linux /proc/[pid]/stat fields 16,17 count CPU ticks of waited-for children.
// Read after the launcher has reaped its descendants. The host CPU alone does
// not measure total cost when staging moves across the process boundary.
async function childTicks() {
  const line = await readFile('/proc/self/stat', 'utf8');
  const fields = line.slice(line.lastIndexOf(')') + 2).split(' ');
  const total = Number(fields[13]) + Number(fields[14]);
  assert.ok(Number.isSafeInteger(total) && total >= 0);
  return total;
}

test('fresh offline Memory processes with host, child and event loop measurements', async t => {
  assert.equal(process.platform, 'linux');
  assert.notEqual(process.getuid(), 0);
  const hz = Number(execFileSync('/usr/bin/getconf', ['CLK_TCK'], { encoding: 'utf8' }));
  assert.ok(Number.isSafeInteger(hz) && hz > 0);
  const count = Number(process.env.FERAE_AGENT_SAMPLES ?? 20);
  assert.ok(Number.isInteger(count) && count >= 1 && count <= 50);
  const archive = await readFile(process.env.FERAE_PLUGIN_MEMORY_ZIP ?? 'work/platform-memory/memory.zip');
  assert.equal(digest(archive), memoryPins.archive_sha256);
  const files = await unpackPlugin(archive, 'memory.zip');
  const request = {
    packageDigest: memoryPins.package_sha256,
    files, model: inspectPackage(files), inputs: {}, tool: 'memory', signal: t.signal,
    // No Ferae DB lease in this microbenchmark. Every check is still called.
    authorize: async () => t.signal.throwIfAborted(),
  };
  const actions = { list: { action: 'list' }, call: { action: 'call', name: 'read_graph', arguments: {}, catalog_digest: catalog } };
  const histogram = monitorEventLoopDelay({ resolution: 5 });
  histogram.enable();
  t.after(() => histogram.disable());
  const run = async operation => {
    await delay(10);
    const before = await childTicks();
    histogram.reset();
    const eventLoop = performance.eventLoopUtilization();
    const cpu = process.cpuUsage(), start = performance.now();
    const result = await executePlugin({ ...request, mcp: actions[operation] });
    const total = performance.now() - start;
    const { user, system } = process.cpuUsage(cpu);
    const active = performance.eventLoopUtilization(eventLoop).active;
    const host = (user + system) / 1000;
    const child = (await childTicks() - before) * 1000 / hz;
    assert.equal(result.exit_code, 0);
    assert.equal(result.dependencies.length, 7);
    assert.equal(result.mcp.tools.length, 9);
    assert.equal(result.mcp.catalog_digest, catalog);
    assert.equal(result.mcp.error, undefined);
    if (operation === 'call') assert.deepEqual(JSON.parse(result.mcp.text.split('\n').at(-1)), { entities: [], relations: [] });
    return {
      wall_ms: round(total), host_cpu_ms: round(host), child_cpu_ms: round(child), total_cpu_ms: round(host + child),
      loop_active_ms: round(active), loop_delay_p95_ms: round(histogram.percentile(95) / 1e6),
      loop_delay_max_ms: round(histogram.max / 1e6), host_rss_mib: round(process.memoryUsage.rss() / 2 ** 20),
    };
  };
  await run('list');
  await run('call');
  const results = { list: [], call: [] }, failed = [];
  for (let i = 0; i < count; i++) {
    for (const name of i % 2 ? ['call', 'list'] : ['list', 'call']) {
      try { results[name].push(await run(name)); }
      catch (error) { failed.push(error); }
    }
  }
  for (const [name, samples] of Object.entries(results)) {
    t.diagnostic(JSON.stringify({ operation: 'executor_' + name, n: count, failures: count - samples.length,
      failure_rate: (count - samples.length) / count, hz, values: distribution(samples), samples }));
  }
  if (failed.length) throw new AggregateError(failed, 'Incomplete isolated executor measurements');
});
