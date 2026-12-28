// Two simultaneous HTTP producers. Keep the same actor on both projects to
// detect fallback to user-based scheduling of jobs without a project_id.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { monitorEventLoopDelay, PerformanceObserver, constants } from 'node:perf_hooks';
import { getHeapStatistics } from 'node:v8';
import { setTimeout as delay } from 'node:timers/promises';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';

requireDisposableDatabase();
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
const origin = 'http://127.0.0.1:4398';
const headers = (token) => ({ cookie: 'ferae_session=' + token, origin });
// Optional sparse arrivals isolate initial dispatch and the cost in empty probes.
const sparse = process.argv.includes('--sparse');
const files = sparse
  ? Array.from({ length: 20 }, (_, i) => ({ short: true, at: 80 + i * 1300, blocks: 2 }))
  : [
      ...Array.from({ length: 40 }, (_, i) => ({ short: false, at: i * 200, blocks: 200 })),
      ...Array.from({ length: 24 }, (_, i) => ({ short: true, at: 80 + i * 333, blocks: 2 })),
    ].sort((a, b) => a.at - b.at);
const profile = process.argv.includes('--upload-profile');
const poll = process.argv.includes('--poll');
assert.ok(!poll || profile);
assert.ok(!profile || !sparse);
const ms = (n) => +n.toFixed(2);

async function produce() {
  const data = files.map(
    ({ blocks, short }, i) =>
      new Blob(
        [
          Array.from(
            { length: blocks },
            (_, j) => [i, j, 'blade cooling 中文 '.repeat(short ? 2 : 62)].join(' ') + '\n\n',
          ).join(''),
        ],
        { type: 'text/markdown' },
      ),
  );
  const checksum = createHash('sha256');
  for (const blob of data) checksum.update(Buffer.from(await blob.arrayBuffer()));
  process.send('ready');
  const [{ token, quick, bulk }] = await once(process, 'message');
  process.disconnect();
  const start = performance.now();
  const attempts = await Promise.all(
    files.map(async ({ at, short }, i) => {
      const body = new FormData();
      body.set('project_id', short ? quick : bulk);
      body.set('title', 'test ' + i);
      body.set('file', data[i], 'fixture.md');
      await delay(Math.max(0, start + at - performance.now()));
      const sent = performance.now();
      const result = await fetch(origin + '/api/v1/documents', {
        method: 'POST',
        headers: profile ? { ...headers(token), 'x-load-order': String(i) } : headers(token),
        body,
        signal: AbortSignal.timeout(30000),
      });
      assert.equal(result.status, 201);
      assert.ok((await result.json()).revision_id);
      return { short, at, sent: ms(sent - start), duration: ms(performance.now() - sent), bytes: data[i].size };
    }),
  );
  console.log(JSON.stringify({ checksum: checksum.digest('hex'), attempts }));
}
function recordMemory() {
  const heap = getHeapStatistics();
  const metrics = {
    heap_limit: heap.heap_size_limit,
    start_used: heap.used_heap_size,
    peak_used: heap.used_heap_size,
    major_collections: 0,
    major_ms: 0,
    total_gc_ms: 0,
    max_gc_ms: 0,
  };
  function observe(entries) {
    for (const entry of entries) {
      metrics.total_gc_ms += entry.duration;
      metrics.max_gc_ms = Math.max(metrics.max_gc_ms, entry.duration);
      if (entry.detail.kind === constants.NODE_PERFORMANCE_GC_MAJOR) {
        metrics.major_collections++;
        metrics.major_ms += entry.duration;
      }
    }
  }
  const observer = new PerformanceObserver((list) => observe(list.getEntries()));
  observer.observe({ entryTypes: ['gc'] });
  return {
    sample() {
      metrics.peak_used = Math.max(metrics.peak_used, process.memoryUsage().heapUsed);
    },
    finish() {
      observe(observer.takeRecords());
      observer.disconnect();
      return metrics;
    },
  };
}

async function run() {
  await mkdir('work', { recursive: true });
  const dir = await mkdtemp('work/fairness-');
  Object.assign(process.env, {
    PUBLIC_ORIGIN: origin,
    DATA_DIR: dir,
    RUN_WORKER: 'false',
    INDEX_ENRICHMENT_ENABLED: 'false',
  });
  const compiled = process.argv.includes('--compiled');
  const { db, migrate } = compiled ? await import('../dist-server/db.js') : await import('../server/db.ts');
  const { createApp } = compiled ? await import('../dist-server/app.js') : await import('../server/app.ts');
  const { hashToken } = compiled ? await import('../dist-server/auth.js') : await import('../server/auth.ts');
  const { startResearchWorker } = compiled ? await import('../dist-server/research/worker.js') : await import('../server/research/worker.ts');
  const app = await createApp({ logger: false });
  const uploads = profile ? (await import('./benchmark-upload-profile.mjs')).profileUploads(app, db) : null;
  const hints = poll
    ? (await import('./benchmark-reading-profile.mjs')).probeBatch(
        (compiled ? await import('../dist-server/research/availability.js') : await import('../server/research/availability.ts')).localQueues.batch,
        'poll',
      )
    : null;
  const user = randomUUID(),
    token = randomUUID(),
    workspace = randomUUID(),
    quick = randomUUID(),
    bulk = randomUUID();
  let stop,
    producer,
    timer,
    claims = 0;
  if (sparse)
    db.on('connect', (client) => {
      const query = client.query.bind(client);
      client.query = (sql, ...args) => {
        if (
          typeof sql === 'string' &&
          sql.includes('SKIP LOCKED') &&
          sql.includes('research_jobs') &&
          args[0]?.[1] === 'batch'
        )
          claims++;
        return query(sql, ...args);
      };
    });
  try {
    await migrate();
    assert.equal((await db.query('SELECT count(*)::int n FROM users')).rows[0].n, 0);
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'test')", [workspace]);
    await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'test','member')", [user, workspace]);
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [
      randomUUID(),
      user,
      hashToken(token),
    ]);
    for (const project of [bulk, quick])
      await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'test')", [
        project,
        workspace,
        user,
      ]);
    await app.listen({ host: '127.0.0.1', port: 4398 });
    producer = fork(new URL(import.meta.url), ['client', ...(sparse ? ['--sparse'] : []), ...(profile ? ['--upload-profile'] : [])]);
    await once(producer, 'message');
    const exited = once(producer, 'exit');
    let peak = 0,
      waiting = 0;
    const loop = monitorEventLoopDelay({ resolution: 5 });
    const memory = process.argv.includes('--diagnose') ? recordMemory() : undefined;
    timer = setInterval(() => {
      memory?.sample();
      peak = Math.max(peak, process.memoryUsage().rss);
      waiting = Math.max(waiting, db.waitingCount);
    }, 25);
    const cpu = process.cpuUsage(),
      start = performance.now();
    loop.enable();
    stop = await startResearchWorker();
    producer.send({ token, quick, bulk });
    // Cancel via the normal route while a large file is being indexed and
    // other work is already waiting. A cancelled attempt must not publish.
    let cancel;
    while (!sparse && performance.now() - start < 30000) {
      await delay(15);
      const active = (
        await db.query(
          `SELECT j.id FROM research_jobs j JOIN project_documents p ON p.document_id=j.document_id
       WHERE j.status='running' AND j.progress->>'stage'='indexing' AND p.project_id=$1
        AND EXISTS (SELECT 1 FROM research_jobs WHERE status='queued')`,
          [bulk],
        )
      ).rows[0];
      if (!active) continue;
      const begin = performance.now();
      const res = await fetch(origin + '/api/v1/jobs/' + active.id + '/cancel', {
        method: 'POST',
        headers: headers(token),
        signal: AbortSignal.timeout(10000),
      });
      assert.ok(res.ok);
      assert.equal((await res.json()).status, 'cancelled');
      cancel = ms(performance.now() - begin);
      break;
    }
    if (!sparse) assert.ok(cancel != null);
    assert.equal((await exited)[0], 0);
    while (performance.now() - start < 180000) {
      if (!(await db.query("SELECT 1 FROM research_jobs WHERE status IN ('running','queued') LIMIT 1")).rowCount) break;
      await delay(75);
    }
    loop.disable();
    const elapsed = ms(performance.now() - start);
    // Older releases close the final attempt in a second statement. Keep the
    // original completion clock, but avoid reading between those two commits.
    // A stuck or mismatched attempt still fails the final assertions below.
    const auditStart = performance.now();
    let settling = 0;
    while ((await db.query(
      `SELECT 1 FROM research_job_attempts a JOIN research_jobs j ON j.id=a.job_id
       WHERE j.kind='parse' AND a.attempt=j.attempts AND a.status='running'
         AND j.status IN ('succeeded','cancelled') LIMIT 1`,
    )).rowCount) {
      if (performance.now() - auditStart >= 2000) throw Error('A terminal job still has a running attempt');
      settling++;
      await delay(10);
    }
    const audit = { rechecks: settling, elapsed_ms: ms(performance.now() - auditStart) };
    const jobs = (
      await db.query(
        `WITH jobs AS (SELECT j.status,a.status AS attempt_status,j.attempts,p.project_id=$1 AS short,
     i.revision_id IS NOT NULL AS published,j.created_at,a.started_at,a.finished_at,
     lead(a.started_at) OVER (ORDER BY a.started_at) AS next_start
     FROM research_jobs j JOIN research_job_attempts a ON a.job_id=j.id JOIN project_documents p ON p.document_id=j.document_id
     LEFT JOIN document_indexes i ON i.revision_id=j.revision_id WHERE j.kind='parse')
     SELECT short,status,attempt_status,attempts,published,
     round(extract(epoch FROM started_at-created_at)*1000,2)::float8 queue_ms,
     round(extract(epoch FROM finished_at-started_at)*1000,2)::float8 execution_ms,
     round(extract(epoch FROM next_start-finished_at)*1000,2)::float8 next_ms FROM jobs ORDER BY started_at`,
        [quick],
      )
    ).rows;
    assert.equal(jobs.length, files.length);
    assert.equal(jobs.filter((j) => j.short).length, sparse ? files.length : 24);
    if (sparse) assert.ok(claims >= files.length && jobs.every((j) => j.status === 'succeeded'));
    assert.equal(jobs.filter((j) => j.status === 'cancelled' && !j.short && j.next_ms !== null).length, sparse ? 0 : 1);
    for (const job of jobs) {
      assert.equal(job.attempts, 1);
      assert.equal(job.attempt_status, job.status);
      assert.ok(['succeeded', 'cancelled'].includes(job.status));
      assert.equal(job.published, job.status === 'succeeded');
    }
    console.log(
      JSON.stringify({
        elapsed_ms: elapsed,
        attempt_audit: audit,
        cancel_http_ms: cancel,
        ...(sparse ? { claims } : {}),
        ...(uploads ? { uploads: uploads(), hints: hints?.() ?? null } : {}),
        ...(memory ? { compiled, memory: memory.finish() } : {}),
        peak,
        waiting,
        loop_p95: ms(loop.percentile(95) / 1e6),
        cpu: process.cpuUsage(cpu),
        jobs,
      }),
    );
  } finally {
    clearInterval(timer);
    if (producer?.exitCode === null) producer.kill();
    await stop?.();
    await app.close();
    await db.end();
    await rm(dir, { recursive: true, force: true });
  }
}
if (process.argv[2] === 'client') await produce();
else await run();
