// Child of benchmark-local-load.mjs. Use the target checkout for every server import.
import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { resolve } from 'node:path';
import { monitorEventLoopDelay, PerformanceObserver } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';

assert.ok(process.send);
requireDisposableDatabase();
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
const [{ schema, actors, projects, tools, source, diagnose, samples }] = await once(process, 'message');
assert.match(schema, /^load_[a-f0-9]{32}$/);
assert.equal(new URL(process.env.DATABASE_URL).searchParams.get('options'), '-csearch_path=' + schema + ',public');
const path = name => resolve(source ? 'server' : 'dist-server', name + (source ? '.ts' : '.js'));
const load = name => import(pathToFileURL(path(name)).href);
const profiler = diagnose ? await import('./profile-local-load.mjs') : null;
const { db, migrate, closeDb } = await load('db');
const { createApp } = await load('app');
const { hashToken } = await load('auth');
const { startResearchWorker } = await load('research/worker');
const { closeProcessingWorker } = await load('processing/client');
const budget = existsSync(path('scheduling/budget')) ? (await load('scheduling/budget')).localBudget() : { batchSlots: 1 };
const workspace = randomUUID();
await migrate();
await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Load')", [workspace]);
for (const { id, tokens } of Object.values(actors)) {
  await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Bench','member')", [id, workspace]);
  for (const token of tokens) {
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [randomUUID(), id, hashToken(token)]);
  }
}
for (const [name, { id, owner }] of Object.entries(projects)) {
  await db.query("INSERT INTO projects(id,workspace_id,owner_id,title,visibility) VALUES($1,$2,$3,$4,'private')", [id, workspace, actors[owner].id, name]);
}
const executors = [];
if (process.env.FERAE_LOCAL_RESULT_CACHE_MB !== undefined) {
  const { projectExecutors } = await load('handoff/domains');
  executors.push(...projectExecutors());
}
if (tools) {
  const { linuxExecutor } = await load('execution/runs');
  const { solvers } = await import('./benchmark-local-load.tools.mjs');
  executors.push(...solvers(actors, projects, tools).map(config => linuxExecutor(config)));
}
const app = await createApp({ logger: false, executors });
const origin = await app.listen({ host: '127.0.0.1', port: 0 });
const stop = await startResearchWorker();
const gc = [], admission = [];
channel('ferae.scheduling.admission').subscribe(info => {
  if (admission.length < 16_384) admission.push(info);
});
const observer = new PerformanceObserver(entries => {
  for (const e of entries.getEntries()) gc.push({ t: e.startTime, ms: e.duration });
});
const loop = monitorEventLoopDelay({ resolution: 10 });
async function signal(data) {
  const response = once(process, 'message');
  process.send(data);
  return (await response)[0];
}
const stopProfiler = samples ? await (await import('./profile-loop-samples.mjs')).startProfiler() : null;
assert.equal(await signal({ origin, budget, cpus: availableParallelism() }), 'start');
const at = performance.now(), cpu = process.cpuUsage(), elu = performance.eventLoopUtilization();
const finishDiagnostics = profiler?.profileLocalLoad(app.server, db, at, samples);
observer.observe({ entryTypes: ['gc'] });
loop.enable();
assert.equal(await signal('started'), 'finish');
loop.disable();
observer.disconnect();
const usage = process.cpuUsage(cpu);
const stats = {
  diagnostics: finishDiagnostics?.(),
  admission: admission.filter(info => info.now >= at).map(info => ({ ...info, now: info.now - at })),
  interval_ms: performance.now() - at, cpu_ms: (usage.user + usage.system) / 1000,
  utilization: performance.eventLoopUtilization(elu).utilization,
  event_loop_ms: { count: loop.count, max: loop.max / 1e6, p50: loop.percentile(50) / 1e6,
    p95: loop.percentile(95) / 1e6, p99: loop.percentile(99) / 1e6 },
  gc: gc.filter(e => e.t >= at).map(e => ({ t: e.t - at, ms: e.ms })),
};
if (stopProfiler) stats.diagnostics.cpu = await stopProfiler(at, stats.diagnostics.stalls);
// A full timing trace may exceed the IPC pipe buffer. Keep the child
// connected until the collector has decoded the last message.
assert.equal(await signal(stats), 'collected');
await stop();
await app.close();
await closeProcessingWorker();
await closeDb();
process.disconnect();
