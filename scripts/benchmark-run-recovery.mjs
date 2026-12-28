// Requires a fresh, disposable *_test database. Kill only the forked test
// worker after its local side effect, never a user-selected process.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';
import { client, sha } from './work-client.mjs';

requireDisposableDatabase();
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
const role = process.argv[2];
const worker = role === 'first' || role === 'replacement';
if (worker) assert.ok(process.send);
await mkdir('work', { recursive: true });
const root = worker ? process.env.DATA_DIR : await mkdtemp(resolve('work', 'recovery-'));
process.env.DATA_DIR = root;
const { db, migrate } = await import('../server/db.ts');
const { createApp } = await import('../server/app.ts');
const { hashToken } = await import('../server/auth.ts');
const { config } = await import('../server/config.ts');
const { submitRun } = await import('../server/runs/store.ts');
const tool = { tool: 'copy', version: '1', environment: 'recovery' };
const bytes = Buffer.from('sample\n1\n2\n');
const receipt = (id) => join(root, id + '.receipt');
const origin = (app) => app.listen({ host: '127.0.0.1', port: 0 });

async function serve() {
  let checks = 0;
  const adapter = {
    ...tool,
    enabled: () => true,
    idempotent: false,
    async submit(request) {
      process.send({ event: 'submitted' });
      const chunks = [];
      for await (const chunk of request.read(request.input.input_version_ids[0])) chunks.push(chunk);
      await writeFile(receipt(request.run_id), Buffer.concat(chunks), { flag: 'wx' });
      process.send({ event: 'receipt' });
      // Intentionally never acknowledge. The parent terminates just this process.
      await delay(30000, undefined, { signal: request.signal });
      throw Error('expected test worker to be terminated');
    },
    async lookup(handle) {
      process.send({ event: 'lookup' });
      if (++checks === 1) return { status: 'unknown' };
      const output = await readFile(receipt(handle.run_id));
      return {
        status: 'succeeded',
        external_id: handle.run_id,
        bytes: (async function* () {
          yield output;
        })(),
        content: { byte_size: output.length, sha256: sha(output) },
        tool_calls: 1,
      };
    },
    async cancel() {},
  };
  const app = await createApp({ executors: [adapter], logger: false });
  process.send({ event: 'ready', origin: await origin(app) });
  await once(process, 'disconnect');
  await app.close();
  await db.end();
}

async function fanout(peers, same, actor, project, version) {
  // Synthetic queues are intentionally unserved. Each subscriber has a
  // separate account. The legacy /jobs benchmark is requester-only.
  const adapter = { tool: 'observer', version: '1', environment: 'test', enabled: () => true };
  const ids = [];
  for (let i = 0; i < (same ? 1 : peers.length); i++) {
    const task = await submitRun(
      actor,
      {
        project_id: project,
        kind: 'csv',
        tool: adapter.tool,
        version: adapter.version,
        environment: adapter.environment,
        input_version_ids: [version],
      },
      randomUUID(),
      [adapter],
    );
    ids.push(task.id);
  }
  const watchers = await Promise.all(
    peers.map(async ({ api }, i) => {
      const id = ids[i % ids.length];
      const watch = api.watch(id, '', AbortSignal.timeout(30000));
      assert.equal((await watch.next()).value.id, id);
      return watch;
    }),
  );
  const observed = watchers.map(async (watch) => {
    let last;
    try {
      for await (const event of watch) last = event.status;
      return last;
    } catch (error) {
      return error.code;
    }
  });
  let reads = 0;
  const query = db.query;
  db.query = function (sql, ...args) {
    if (typeof sql === 'string' && sql.includes('to_jsonb(snapshot)')) reads++;
    return query.call(this, sql, ...args);
  };
  try {
    for (const changing of [false, true]) {
      reads = 0;
      let peak = 0;
      const cpu = process.cpuUsage();
      for (let tick = 0; tick < 4; tick++) {
        if (changing)
          await db.query(
            "UPDATE research_jobs SET progress=jsonb_build_object('stage',$1::text) WHERE id=ANY($2::uuid[])",
            [tick % 2 === 0 ? 'executing' : 'uploading', ids],
          );
        await delay(1000);
        peak = Math.max(peak, process.memoryUsage().rss);
      }
      const cost = process.cpuUsage(cpu);
      assert.ok(reads > 0);
      console.log(
        JSON.stringify({
          same,
          changing,
          n: peers.length,
          seconds: 4,
          reads,
          cpu_ms: (cost.user + cost.system) / 1000,
          peak,
        }),
      );
    }
  } finally {
    db.query = query;
  }
  await db.query('DELETE FROM project_members WHERE user_id=$1 AND project_id=$2', [peers[0].id, project]);
  await db.query("UPDATE research_jobs SET status='cancelled',cancel_requested=true WHERE id=ANY($1::uuid[])", [ids]);
  const [revoked, ...stillAuthorized] = await Promise.all(observed);
  assert.equal(revoked, 'access_changed');
  assert.ok(stillAuthorized.every((s) => s === 'cancelled'));
  await assert.rejects(peers[0].api.watch(ids[0]).next(), { status: 404 });
  console.log(JSON.stringify({ same, revoked: 1, continued: stillAuthorized.length }));
  await db.query("INSERT INTO project_members(user_id,project_id,role) VALUES($1,$2,'viewer')", [peers[0].id, project]);
}

async function run() {
  const app = await createApp({ logger: false });
  const workers = [];
  let submissions = 0,
    checks = 0;
  const start = async (name) => {
    const child = fork(new URL(import.meta.url), [name]);
    workers.push(child);
    child.on('message', ({ event }) => {
      if (event === 'submitted') submissions++;
      if (event === 'lookup') checks++;
    });
    const [ready] = await once(child, 'message', { signal: AbortSignal.timeout(30000) });
    assert.equal(ready.event, 'ready');
    return { child, url: ready.origin };
  };
  try {
    await migrate();
    assert.equal((await db.query('SELECT count(*)::int n FROM users')).rows[0].n, 0);
    const workspace = randomUUID(),
      project = randomUUID(),
      url = await origin(app);
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'test')", [workspace]);
    const account = async () => {
      const id = randomUUID(),
        token = randomUUID();
      await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'test','member')", [id, workspace]);
      await db.query(
        "INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
        [randomUUID(), id, hashToken(token)],
      );
      return { id, token, api: client(url, token, config.publicOrigin) };
    };
    const owner = await account();
    await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'test')", [
      project,
      workspace,
      owner.id,
    ]);
    const peers = [];
    for (let i = 0; i < 24; i++) {
      const peer = await account();
      await db.query("INSERT INTO project_members(user_id,project_id,role) VALUES($1,$2,'viewer')", [peer.id, project]);
      peers.push(peer);
    }
    const input = await owner.api.save({ project_id: project, kind: 'csv' }, bytes);
    const first = await start('first');
    const sender = client(first.url, owner.token, config.publicOrigin);
    const delivered = new Promise((resolve) => {
      first.child.on('message', ({ event }) => {
        if (event === 'receipt') resolve();
      });
    });
    const job = await sender.submit({ ...tool, kind: 'csv', project_id: project, input_version_ids: [input.id] });
    const before = sender.watch(job.id, '', AbortSignal.timeout(10000));
    const cursor = (await before.next()).value.event_cursor;
    await before.return();
    const timer = new AbortController();
    await Promise.race([
      delivered,
      delay(20000, null, { signal: timer.signal }).then(() => assert.fail('missing receipt')),
    ]);
    timer.abort();
    const stopped = once(first.child, 'exit');
    first.child.kill('SIGKILL');
    assert.equal((await stopped)[1], 'SIGKILL');
    const killed = performance.now();
    await start('replacement');
    const actor = { id: owner.id, workspace_id: workspace, role: 'member', name: 'test' };
    for (const same of [true, false]) await fanout(peers, same, actor, project, input.id);
    const resumed = peers[1].api.watch(job.id, cursor, AbortSignal.timeout(90000));
    let last,
      unknown = false;
    for await (const state of resumed) {
      assert.equal(state.id, job.id);
      if (state.status === 'unknown') unknown = true;
      last = state;
    }
    const elapsed = performance.now() - killed;
    assert.ok(unknown);
    assert.equal(last.status, 'succeeded');
    assert.equal(last.dispatch_checks, 3);
    assert.equal(last.submit_reservations, 1);
    assert.equal(submissions, 1);
    assert.equal(checks, 2);
    const versions = (
      await db.query('SELECT id,input_ids FROM work_versions WHERE run_id=$1 AND sealed_at IS NOT NULL', [job.id])
    ).rows;
    assert.deepEqual(versions, [{ id: last.result.version_id, input_ids: [input.id] }]);
    assert.deepEqual(Buffer.from(await (await owner.api.content(last.result.version_id)).arrayBuffer()), bytes);
    console.log(
      JSON.stringify({
        sigkill: 1,
        recovery_ms: elapsed,
        unknown,
        submissions,
        checks,
        publications: versions.length,
        queue_ms: last.queue_ms,
        execution_ms: last.execution_ms,
        publication_ms: last.publication_ms,
      }),
    );
  } finally {
    for (const child of workers)
      if (child.connected) {
        const ended = once(child, 'exit');
        child.disconnect();
        await ended;
      }
    await app.close();
    await db.end();
    await rm(root, { recursive: true, force: true });
  }
}
if (worker) await serve();
else await run();
