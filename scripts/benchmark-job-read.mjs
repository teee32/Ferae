// Synthetic HTTP reads only. Run from a compiled checkout root with a fresh test database.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';

const types = ['document', 'project', 'both'];
const ms = (v) => Math.round(v * 1000) / 1000;
if (process.argv[2] === 'client') {
  const clientCpu = process.env.FERAE_BENCH_CLIENT_CPU;
  if (clientCpu) {
    assert.match(clientCpu, /^\d+$/);
    execFileSync('taskset', ['-pc', clientCpu, String(process.pid)]);
  }
  process.send('ready');
  const [{ origin, token, jobs, offset }] = await once(process, 'message');
  // One request per 20 ms. Rotate the first scope across fresh processes.
  const start = performance.now();
  const samples = await Promise.all(Array.from({ length: 315 }, async (_, i) => {
    const key = types[(i + offset) % types.length];
    const entry = jobs[key][Math.floor(i / 3) % 12];
    const at = i * 20;
    await delay(Math.max(0, start + at - performance.now()));
    const sent = performance.now();
    const res = await fetch(origin + '/api/v1/jobs/' + entry.id, {
      headers: { cookie: 'ferae_session=' + token },
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(res.status, 200);
    const job = await res.json();
    assert.equal(job.id, entry.id);
    assert.equal(job.kind, key === 'project' ? 'suggestions' : 'parse');
    assert.equal(job.revision_id, entry.revision);
    assert.ok(!Object.hasOwn(job, 'parser_access'));
    return [ms(sent - start - at), ms(performance.now() - sent)];
  }));
  process.send(samples);
  process.disconnect();
} else {
  requireDisposableDatabase();
  assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
  assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
  const offset = Number(process.argv[2]);
  assert.ok([0, 1, 2].includes(offset));
  await mkdir('work', { recursive: true });
  const dir = await mkdtemp('work/read-scope-');
  Object.assign(process.env, {
    PUBLIC_ORIGIN: 'http://127.0.0.1', DATA_DIR: dir, RUN_WORKER: 'false', RATE_LIMIT_PER_MINUTE: '6000',
  });
  const { db, migrate } = await import('../dist-server/db.js');
  const { createApp } = await import('../dist-server/app.js');
  const { hashToken } = await import('../dist-server/auth.js');
  const app = await createApp({ logger: false });
  let client;
  try {
    await migrate();
    assert.equal((await db.query('SELECT count(*)::int n FROM users')).rows[0].n, 0);
    const [workspace, owner, editor, project, token] = Array.from({ length: 5 }, () => randomUUID());
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'benchmark')", [workspace]);
    for (const id of [owner, editor]) {
      await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'test','member')", [id, workspace]);
    }
    await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'scope')", [project, workspace, owner]);
    await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [project, editor]);
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [randomUUID(), editor, hashToken(token)]);
    const jobs = { document: [], project: [], both: [] };
    for (let i = 0; i < 12; i++) {
      for (const key of types) {
        const id = randomUUID();
        const doc = key === 'project' ? null : randomUUID();
        const revision = doc ? randomUUID() : null;
        if (doc) {
          await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'test','markdown')", [doc, workspace, owner]);
          await db.query(
            `INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status)
            VALUES($1,$2,'test','sample.md','text/markdown','synthetic',0,'queued')`, [revision, doc]);
          await db.query('UPDATE documents SET current_revision_id=$1 WHERE id=$2', [revision, doc]);
          await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project, doc]);
        }
        await db.query(`INSERT INTO research_jobs(id,user_id,workspace_id,kind,document_id,revision_id,project_id)
            VALUES($1,$2,$3,$4,$5,$6,$7)`, [id, editor, workspace, doc ? 'parse' : 'suggestions', doc, revision, key === 'document' ? null : project]);
        jobs[key].push({ id, revision });
      }
    }
    const origin = await app.listen({ port: 0, host: '127.0.0.1' });
    client = fork(new URL(import.meta.url), ['client']);
    await once(client, 'message');
    const exit = once(client, 'exit');
    const received = once(client, 'message');
    const loop = monitorEventLoopDelay({ resolution: 5 });
    const cpu = process.cpuUsage();
    let waiting = 0, rss = 0;
    const timer = setInterval(() => {
      waiting = Math.max(waiting, db.waitingCount);
      rss = Math.max(rss, process.memoryUsage().rss);
    }, 25).unref();
    loop.enable();
    client.send({ origin, token, offset, jobs });
    const samples = await Promise.race([received.then(([rows]) => rows), exit.then(() => { throw new Error('Incomplete client'); })]);
    loop.disable();
    clearInterval(timer);
    const { user, system } = process.cpuUsage(cpu);
    assert.equal(samples.length, 315);
    assert.equal((await exit)[0], 0);
    console.log(JSON.stringify({ offset, samples, rss, waiting, cpu_us: user + system, loop_p95_ns: loop.percentile(95) }));
  } finally {
    if (client?.connected) client.kill();
    await app.close();
    await db.end();
    await rm(dir, { force: true, recursive: true });
  }
}
