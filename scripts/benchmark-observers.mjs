// Run under node --import tsx against an empty disposable database.
import { get } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';

requireDisposableDatabase();
assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
const { db, migrate } = await import('../server/db.ts');
const { createApp } = await import('../server/app.ts');
const { hashToken } = await import('../server/auth.ts');
const { claimJob, finishJob } = await import('../server/research/jobs.ts');
const workspace = randomUUID(),
  user = randomUUID(),
  a = randomUUID(),
  b = randomUUID();
const n = 24;
const documents = process.argv.includes('--documents');
const ids = Array.from({ length: n }, () => randomUUID());
const app = await createApp({ logger: false });
async function run() {
  await migrate();
  assert.equal((await db.query('SELECT count(*)::int n FROM users')).rows[0].n, 0);
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'benchmark')", [workspace]);
  await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'benchmark','owner')", [user, workspace]);
  for (const project of [a, b])
    await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'test')", [
      project,
      workspace,
      user,
    ]);
  const cookies = [];
  for (const id of ids) {
    const token = randomUUID();
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [
      randomUUID(),
      user,
      hashToken(token),
    ]);
    cookies.push('ferae_session=' + token);
    if (documents) {
      // Match upload publication: parse jobs pin a document and a revision
      // without making the job itself a project-scoped resource.
      const doc = randomUUID(),
        revision = randomUUID();
      await db.query(
        "INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'seed','markdown')",
        [doc, workspace, user],
      );
      await db.query(
        `INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status)
        VALUES($1,$2,'test','sample.md','text/markdown','synthetic',0,'queued')`,
        [revision, doc],
      );
      await db.query('UPDATE documents SET current_revision_id=$1 WHERE id=$2', [revision, doc]);
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [a, doc]);
      await db.query(
        `INSERT INTO research_jobs(id,user_id,workspace_id,kind,document_id,revision_id)
        VALUES($1,$2,$3,'parse',$4,$5)`,
        [id, user, workspace, doc, revision],
      );
    } else {
      await db.query(
        "INSERT INTO research_jobs(id,user_id,workspace_id,kind,project_id) VALUES($1,$2,$3,'suggestions',$4)",
        [id, user, workspace, a],
      );
    }
  }
  const origin = await app.listen({ port: 0, host: '127.0.0.1' });
  let reads = 0;
  const query = db.query.bind(db);
  db.query = (sql, ...params) => {
    if (/SELECT .*?(sessions s|FROM research_jobs|FROM projects|FROM documents|FROM document_revisions)/is.test(sql))
      reads++;
    return query(sql, ...params);
  };
  // Count only the initial HTTP request through the first verified event.
  // Use independent sessions, no copied permission decision, and close every
  // response before the next round. Timer polls can add reads to a round.
  if (process.argv.includes('--opening')) {
    for (const [clients, same] of [[1, true], [4, true], [n, true], [n, false]]) {
      const samples = [];
      for (let round = 0; round < 10; round++) {
        reads = 0;
        const cpu = process.cpuUsage();
        const connections = await Promise.all(cookies.slice(0, clients).map(async (cookie, i) => {
          const job = ids[same ? 0 : i];
          const begin = performance.now();
          const res = await fetch(origin + '/api/v1/jobs/' + job + '/events', {
            headers: { cookie }, signal: AbortSignal.timeout(15000),
          });
          assert.equal(res.status, 200);
          const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
          let frame = '';
          while (!frame.includes('\n\n')) {
            const { value, done } = await reader.read();
            assert.equal(done, false);
            frame += value;
            assert.ok(frame.length < 65536);
          }
          const ms = performance.now() - begin;
          assert.match(frame, /^event: job$/m);
          const data = JSON.parse(frame.match(/^data: (.+)$/m)[1]);
          assert.equal(data.id, job);
          assert.equal(data.status, 'queued');
          return { reader, ms };
        }));
        const cost = process.cpuUsage(cpu);
        const sample = { first_ms: connections.map(c => c.ms), reads, cpu_ms: (cost.user + cost.system) / 1000 };
        await Promise.all(connections.map(c => c.reader.cancel()));
        if (round >= 2) samples.push(sample);
        await delay(50);
      }
      console.log(JSON.stringify({ documents, same, clients, warmup: 2, samples }));
    }
    return;
  }
  for (const same of [true, false]) {
    const abort = new AbortController();
    const clients = await Promise.all(
      cookies.map(async (cookie, i) => {
        const res = await fetch(origin + '/api/v1/jobs/' + ids[same ? 0 : i] + '/events', {
          headers: { cookie },
          signal: abort.signal,
        });
        assert.equal(res.status, 200);
        const reader = res.body.getReader();
        assert.match(new TextDecoder().decode((await reader.read()).value), /event: job/);
        return reader;
      }),
    );
    for (const changing of [false, true]) {
      const cpu = process.cpuUsage();
      reads = 0;
      let peak = 0;
      for (let tick = 1; tick <= 4; tick++) {
        if (changing) await db.query("UPDATE research_jobs SET progress=jsonb_build_object('tick',$1::int)", [tick]);
        await delay(1000);
        peak = Math.max(peak, process.memoryUsage().rss);
      }
      const cost = process.cpuUsage(cpu);
      console.log(
        JSON.stringify({
          documents,
          same,
          changing,
          n,
          seconds: 4,
          reads,
          cpu_ms: (cost.user + cost.system) / 1000,
          peak,
        }),
      );
    }
    abort.abort();
    await Promise.allSettled(clients.map((c) => c.cancel()));
    await delay(100);
  }
  // Fill a real TCP connection without reading it. A second peer consumes every
  // update. After a terminal transition the paused peer reconnects by the same ID.
  const pausedUrl = origin + '/api/v1/jobs/' + ids[0] + '/events';
  const paused = await new Promise((resolve, reject) =>
    get(pausedUrl, { headers: { cookie: cookies[0] } }, (response) => {
      response.pause();
      response.on('error', () => {});
      resolve(response);
    }).on('error', reject),
  );
  const fast = await fetch(pausedUrl, { headers: { cookie: cookies[1] }, signal: AbortSignal.timeout(25000) });
  const consumed = (async () => {
    let bytes = 0,
      last = '';
    for await (const part of fast.body) {
      bytes += part.length;
      last = (last + new TextDecoder().decode(part)).slice(-1024);
    }
    assert.match(last, /event: complete/);
    return bytes;
  })();
  for (let i = 0; i < 7; i++) {
    await db.query(
      "UPDATE research_jobs SET progress=jsonb_build_object('tick',$2::int,'pad',repeat('x',850000)) WHERE id=$1",
      [ids[0], i],
    );
    await delay(1100);
  }
  await db.query("UPDATE research_jobs SET status='failed',error_code='fixture_error',progress='{}' WHERE id=$1", [
    ids[0],
  ]);
  const bytes = await consumed;
  paused.resume();
  await delay(300);
  console.log(JSON.stringify({ paused_complete: paused.complete, fast_bytes: bytes }));
  paused.destroy();
  const replay = await (await fetch(pausedUrl, { headers: { cookie: cookies[0], 'last-event-id': '1' } })).text();
  assert.match(replay, /fixture_error/);
  assert.match(replay, /event: complete/);
  // Use a separate project-A job to keep the scheduling fixture at 24 long jobs.
  await db.query(
    "INSERT INTO research_jobs(id,user_id,workspace_id,kind,project_id) VALUES($1,$2,$3,'suggestions',$4)",
    [randomUUID(), user, workspace, a],
  );
  const short = randomUUID();
  await db.query(
    "INSERT INTO research_jobs(id,user_id,workspace_id,kind,project_id) VALUES($1,$2,$3,'suggestions',$4)",
    [short, user, workspace, b],
  );
  const start = performance.now();
  for (let before = 0; before <= n; before++) {
    const job = await claimJob('batch');
    if (job.id === short) {
      console.log(JSON.stringify({ short_wait_ms: performance.now() - start, before, long_ms: 80 }));
      break;
    }
    await delay(80);
    await finishJob(job, 'succeeded', {});
  }
}

try {
  await run();
} finally {
  await app.close();
  await db.end();
}
