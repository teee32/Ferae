#!/usr/bin/env node
// Optional Linux endurance check. No URL, profile, existing PGDATA, or external model.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, open, readFile, readdir, rm, statfs, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { cpus, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';
import { postmaster, sample } from './benchmark-processing-matrix.resources.mjs';
import { verifyRelease } from './release.mjs';
import { client, sha } from './work-client.mjs';

const { values } = parseArgs({ options: {
  candidate: { type: 'string', default: '.' }, report: { type: 'string' }, smoke: { type: 'boolean' },
  minutes: { type: 'string', default: '75' },
} });
assert.ok(process.platform === 'linux' && process.getuid() !== 0 && process.versions.node.startsWith('24.'),
  'Run as a non-root Linux user with Node 24');
const minutes = Number(values.minutes);
assert.ok(Number.isSafeInteger(minutes) && minutes >= 1 && minutes <= 90);
assert.ok(values.report, 'Supply --report with a new file path');
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1', 'Set FERAE_INTEGRATION_TESTS=1 for this disposable test');
assert.ok(!process.env.DATABASE_URL && !process.env.PGDATA, 'Unset inherited database settings');
process.umask(0o077);
const candidate = resolve(values.candidate);
const seconds = values.smoke ? 12 : 60 * minutes;
const period = values.smoke ? 4 : 30;
const now = () => performance.now();
const round = value => Number(value.toFixed(3));
const read = async path => (await readFile(path, 'utf8')).trim();
const affinity = async pid => (await read('/proc/' + pid + '/status')).match(/^Cpus_allowed_list:\s*(.*)$/m)[1];
const cpu = await affinity('self');
assert.match(cpu, /^\d+$/, 'Use taskset -c with a single available CPU');
const space = await statfs(tmpdir());
assert.ok(space.bavail * space.bsize > 1.3 * 1024 ** 3, 'Keep over 1.3 GiB free on the test filesystem');

async function identity() {
  const build = await verifyRelease(candidate);
  assert.match(build.git_sha, /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
  assert.ok(build.dirty === false || build.dirty === null, 'Use a clean checkout or a pinned source archive');
  const driver = {};
  for (const file of ['soak-backend.mjs', 'work-client.mjs', 'release.mjs', 'benchmark-processing-matrix.resources.mjs',
    '../tests/database/disposable-database.mjs']) driver[file] = sha(await readFile(new URL(file, import.meta.url)));
  return { build, driver };
}

const report = {
  kind: 'ferae-backend-soak-v1', status: 'incomplete', started: new Date().toISOString(), sources: await identity(),
  controls: { seconds, job_period_s: period, kernel: release(), arch: process.arch, node: process.version,
    cpu: cpus()[0].model, affinity: cpu, memory_max: await read('/sys/fs/cgroup/memory.max'),
    cpu_max: await read('/sys/fs/cgroup/cpu.max'), old_space_mib: 256, pool: 12, concurrent_reads: 5 },
  windows: [], cleanup: {}, errors: [],
};
const output = await open(resolve(values.report), 'wx', 0o600);
async function checkpoint() {
  const bytes = Buffer.from(JSON.stringify(report, null, 2) + '\n');
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await output.write(bytes, offset, bytes.length - offset, offset);
    assert.ok(bytesWritten > 0);
    offset += bytesWritten;
  }
  await output.truncate(offset);
}
const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort());
const wait = ms => delay(ms, undefined, { signal: stop.signal });
const secret = () => randomBytes(32).toString('hex');
async function port() {
  const server = createServer();
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  const result = server.address().port;
  await new Promise(ok => server.close(ok));
  return result;
}
async function until(probe, timeout = 30_000) {
  const deadline = now() + timeout;
  do {
    stop.signal.throwIfAborted();
    const value = await probe();
    if (value) return value;
    await wait(50);
  } while (now() < deadline);
  throw new Error('Timed out waiting for the test service');
}

function launch(program, args, env, name) {
  const child = spawn(program, args, { cwd: candidate, env, stdio: 'ignore' });
  const closed = new Promise(done => {
    child.once('error', error => done(error.code));
    child.once('close', (code, signal) => done(code ?? signal));
  });
  return {
    pid: child.pid,
    alive() { assert.ok(child.pid && child.exitCode === null && !child.signalCode, name + ' exited early'); },
    async close() {
      const requested = child.kill(name === 'postgres' ? 'SIGINT' : 'SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
      try {
        report.cleanup[name] = await closed;
        assert.ok(requested && report.cleanup[name] === 0, name + ' failed to shut down cleanly');
      } finally { clearTimeout(timer); }
    },
  };
}

async function database(tmp, cleanup) {
  const dir = join(tmp, 'db'), pwfile = join(tmp, 'pw'), password = secret(), user = 'soak_test';
  const address = await port();
  const url = 'postgresql://' + user + ':' + password + '@127.0.0.1:' + address + '/soak_test';
  requireDisposableDatabase(url);
  for (const name of Object.keys(process.env)) if (name.startsWith('PG')) delete process.env[name];
  const { default: pg } = await import('pg');
  const env = { PATH: process.env.PATH, HOME: tmp, TMPDIR: tmp, LANG: 'C.UTF-8', TZ: 'UTC' };
  const exec = (command, args, options = env) => execFileSync(command, args, { env: options, stdio: 'pipe', timeout: 60_000 });
  await writeFile(pwfile, password + '\n', { flag: 'wx' });
  exec('initdb', ['-D', dir, '-U', user, '-A', 'scram-sha-256', '--pwfile=' + pwfile, '--encoding=UTF8']);
  await rm(pwfile);
  const postgres = launch('postgres', ['-D', dir, '-h', '127.0.0.1', '-p', String(address), '-c', 'unix_socket_directories=',
    '-c', 'shared_buffers=32MB', '-c', 'max_connections=20', '-c', 'work_mem=1MB', '-c', 'maintenance_work_mem=16MB',
    '-c', 'min_wal_size=32MB', '-c', 'max_wal_size=64MB'], env, 'postgres');
  cleanup.defer(() => postgres.close());
  await until(async () => {
    postgres.alive();
    const lines = await read(join(dir, 'postmaster.pid')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    return lines.startsWith(postgres.pid + '\n') && lines.endsWith('\nready');
  });
  exec('createdb', ['-w', '-h', '127.0.0.1', '-p', String(address), '-U', user, 'soak_test'], { ...env, PGPASSWORD: password });
  const db = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000, statement_timeout: 15_000 });
  await db.connect();
  cleanup.defer(() => db.end());
  db.on('error', () => stop.abort());
  const { rows: [pgInfo] } = await db.query(`SELECT pg_backend_pid() pid, current_setting('server_version') AS version,
    current_setting('fsync') AS fsync, current_setting('full_page_writes') AS full_page_writes,
    current_setting('synchronous_commit') AS synchronous_commit, current_setting('shared_buffers') AS shared_buffers,
    (SELECT count(*)::int FROM pg_tables WHERE schemaname='public') AS public_tables`);
  assert.equal(postmaster(pgInfo.pid), postgres.pid);
  delete pgInfo.pid;
  assert.ok(pgInfo.public_tables === 0 && pgInfo.fsync === 'on' && pgInfo.full_page_writes === 'on' &&
    pgInfo.synchronous_commit === 'on' && pgInfo.version.startsWith('17.'));
  assert.equal(await affinity(postgres.pid), cpu);
  report.controls.postgres = pgInfo;
  return { db, postgres, url };
}

async function service(tmp, cleanup, { db, url }) {
  const data = join(tmp, 'data');
  await mkdir(data);
  const address = await port(), origin = 'http://127.0.0.1:' + address;
  const start = now();
  const app = launch(process.execPath, ['--max-old-space-size=256', 'dist-server/index.js'], {
    PATH: process.env.PATH, LANG: 'C.UTF-8', TZ: 'UTC', HOME: tmp, TMPDIR: data, NODE_ENV: 'production',
    HOST: '127.0.0.1', PORT: String(address), PUBLIC_ORIGIN: origin, DATABASE_URL: url, DATA_DIR: data,
    MASTER_KEY: randomBytes(32).toString('base64'), RUN_WORKER: 'true', DATABASE_POOL_SIZE: '12',
    FERAE_BATCH_SLOTS: '1', FERAE_PROCESSING_SLOTS: '1', INDEX_ENRICHMENT_ENABLED: 'true',
  }, 'app');
  cleanup.defer(() => app.close());
  await until(async () => {
    app.alive();
    const response = await fetch(origin + '/health', { redirect: 'error', signal: AbortSignal.timeout(5000) })
      .catch(error => { if (error.cause?.code !== 'ECONNREFUSED') throw error; });
    if (!response) return false;
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status, 'ok');
    return true;
  }, 60_000);
  report.ready_ms = round(now() - start);
  assert.equal(await affinity(app.pid), cpu);
  assert.equal((await db.query('SELECT * FROM schema_migrations')).rowCount, report.sources.build.migrations.count);
  report.controls.extensions = (await db.query("SELECT extname,extversion FROM pg_extension WHERE extname IN ('vector','pg_trgm') ORDER BY 1")).rows;
  const workspace = randomUUID(), user = randomUUID(), token = secret();
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Soak')", [workspace]);
  await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Reader','owner')", [user, workspace]);
  await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '2 hours')",
    [randomUUID(), user, sha(token)]);
  const api = client(origin, token);
  const { csrf_token } = await api.get('/auth/me');
  assert.ok(csrf_token);
  const request = (path, options = {}) => api.request(path, {
    ...options, extra: { ...options.extra, 'x-csrf-token': csrf_token },
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(15_000)]),
  });
  return { app, user, request };
}

function article(title, count) {
  const rows = Array.from({ length: count }, (_, i) =>
    (title + ' row' + String(i).padStart(3, '0') + ' ' + 'pressure 流量 17 '.repeat(75)).trim());
  return { rows, name: title + '.md', bytes: Buffer.from(rows.join('\n\n')) };
}

async function upload(request, item) {
  const raw = new FormData();
  raw.set('file', new Blob([item.bytes], { type: 'text/markdown' }), item.name);
  const reply = await request('/documents', { method: 'POST', raw });
  assert.equal(reply.status, 201);
  const doc = await reply.json();
  assert.ok(doc.id && doc.revision_id && doc.job_id);
  return doc;
}

async function indexed(db, doc, item) {
  await until(async () => {
    const { rows } = await db.query(`SELECT coalesce(payload->>'target',kind) AS target,status,attempts,
      processing_plan->'processors'->>'text' AS processor FROM research_jobs
      WHERE revision_id=$1 AND document_id=$2 ORDER BY target`, [doc.revision_id, doc.id]);
    assert.ok(rows.every(row => ['queued', 'running', 'succeeded'].includes(row.status)));
    if (rows.length < 3 || !rows.every(row => row.status === 'succeeded')) return false;
    assert.deepEqual(rows.map(row => row.target), ['lexical', 'parse', 'structure']);
    assert.ok(rows.every(row => row.attempts === 1 && row.processor === 'legacy'));
    return true;
  });
  const { rows } = await db.query(`SELECT b.id,b.text,b.ordinal,b.content_hash,b.heading,b.locator,i.fingerprint
    FROM documents d JOIN document_indexes i ON d.current_revision_id=i.revision_id
    JOIN source_blocks b ON b.revision_id=i.revision_id AND b.document_id=d.id
    JOIN source_lexical_indexes l ON b.id=l.block_id AND b.content_hash=l.content_hash
    WHERE d.id=$1 AND i.revision_id=$2 AND (SELECT count(*) FROM document_enrichments e
      WHERE e.revision_id=i.revision_id AND e.source_fingerprint=i.fingerprint AND e.target IN ('lexical','structure'))=2
    ORDER BY b.ordinal`, [doc.id, doc.revision_id]);
  assert.equal(rows.length, item.rows.length);
  // PostgreSQL jsonb changes key order. Reconstruct the original typed locator
  // from the input before recomputing the published source fingerprint.
  let offset = 0;
  const expected = item.rows.map((text, ordinal) => {
    const row = rows[ordinal];
    const digest = sha(doc.revision_id + ':' + ordinal + ':' + text);
    const id = [digest.slice(0, 8), digest.slice(8, 12), '5' + digest.slice(13, 16),
      'a' + digest.slice(17, 20), digest.slice(20, 32)].join('-');
    const locator = { type: 'markdown', path: item.name, start: offset, end: offset + text.length,
      start_line: 2 * ordinal + 1, end_line: 2 * ordinal + 1, quote: text, revision_id: doc.revision_id };
    offset += text.length + 2;
    assert.ok(row.id === id && row.ordinal === ordinal && row.text === text && row.content_hash === sha(text) &&
      row.heading === item.name);
    assert.deepEqual(row.locator, locator);
    return { text, heading: item.name, locator };
  });
  assert.equal(rows[0].fingerprint, sha(JSON.stringify(expected)));
  return rows;
}

// Consume committed frames only. Returning early cancels the body, disconnecting the observer.
async function events(request, id, cursor) {
  const response = await request('/jobs/' + id + '/events', { extra: cursor ? { 'Last-Event-ID': cursor } : {} });
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  let pending = '', previous = cursor, terminal = false, complete = false;
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    pending = (pending + chunk).replaceAll('\r\n', '\n');
    let end;
    while ((end = pending.indexOf('\n\n')) >= 0) {
      const frame = pending.slice(0, end);
      pending = pending.slice(end + 2);
      if (frame.startsWith(':')) continue;
      const type = frame.match(/^event: (.+)$/m)?.[1];
      const payload = JSON.parse(frame.match(/^data: (.+)$/m)[1]);
      assert.equal(payload.id, id);
      if (type === 'complete') {
        assert.ok(terminal && !complete && payload.status === 'succeeded');
        complete = true;
        continue;
      }
      assert.equal(type, 'job');
      assert.ok(!terminal && ['queued', 'running', 'succeeded'].includes(payload.status));
      const next = frame.match(/^id: (\d+)$/m)?.[1];
      assert.ok(next && next === payload.event_cursor && BigInt(next) > BigInt(previous ?? 0));
      terminal = payload.status === 'succeeded';
      if (!cursor) {
        assert.ok(!terminal);
        return next;
      }
      previous = next;
    }
  }
  assert.ok(complete && !pending);
}

async function parallel(promises) {
  const results = await Promise.allSettled(promises);
  const errors = results.filter(item => item.status === 'rejected').map(item => item.reason);
  if (errors.length) throw new AggregateError(errors);
}

async function workload({ db, postgres }, { app, request, user }) {
  const articleInput = article('anchor', 12);
  const doc = await upload(request, articleInput);
  const blocks = await indexed(db, doc, articleInput);
  const file = articleInput.bytes, etag = '"' + sha(file) + '"';
  const base = '/documents/' + doc.id, revision = doc.revision_id;
  const json = async path => (await request(path)).json();
  const saved = await (await request(base + '/position', { method: 'PUT', data: {
    revision_id: revision, operation_id: randomUUID(), version: 0, progress: .5,
    locator: { type: 'markdown', revision_id: revision, start_line: 3 },
  } })).json();
  assert.equal(saved.version, 1);
  report.reference = { bytes: file.length, blocks: blocks.length, sha256: sha(file) };
  const totals = {};
  const measure = async (kind, operation) => {
    const started = now();
    try {
      const value = await operation();
      (totals[kind] ??= []).push(now() - started);
      return value;
    } catch (error) {
      error.operation = kind;
      throw error;
    }
  };
  function readers(index) {
    const which = index % blocks.length, offset = (index * 701) % (file.length - 2048);
    return parallel([
      measure('session', async () => assert.equal((await json('/auth/me')).user.id, user)),
      measure('position', async () => {
        const result = await json(base + '/position');
        assert.ok(result.revision_id === revision && result.version === 1 && result.progress === .5 &&
          result.locator.start_line === 3 && !result.conflicts.length);
      }),
      measure('blocks', async () => {
        const page = await json(base + '/blocks?limit=12&revision_id=' + revision);
        assert.equal(page.index.fingerprint, blocks[0].fingerprint);
        assert.equal(page.items.length, blocks.length);
        for (const [i, row] of page.items.entries()) {
          assert.ok(row.revision_id === revision && row.id === blocks[i].id && row.text === blocks[i].text);
          assert.deepEqual(row.locator, blocks[i].locator);
        }
      }),
      measure('search', async () => {
        const query = 'anchor row' + String(which).padStart(3, '0');
        const result = await json('/search?mode=fulltext&limit=10&q=' + encodeURIComponent(query));
        assert.equal(result.items.length, 1);
        const [hit] = result.items;
        assert.ok(hit.id === blocks[which].id && hit.revision_id === revision && hit.text === blocks[which].text);
      }),
      measure('range', async () => {
        const last = offset + 2047;
        const response = await request(base + '/file?revision_id=' + revision, {
          extra: { range: 'bytes=' + offset + '-' + last, 'if-range': etag },
        });
        assert.equal(response.status, 206);
        assert.equal(response.headers.get('etag'), etag);
        assert.equal(response.headers.get('content-range'), 'bytes ' + offset + '-' + last + '/' + file.length);
        assert.ok(Buffer.from(await response.arrayBuffer()).equals(file.subarray(offset, last + 1)));
      }),
    ]);
  }
  async function jobs(index) {
    const item = article('trial' + index, 2);
    // As in measure-ferae.workload.mjs, gate publication in this disposable DB.
    // This makes the first SSE snapshot demonstrably nonterminal on fast machines.
    let target, cursor;
    await db.query('BEGIN');
    try {
      await db.query('LOCK TABLE source_blocks IN SHARE MODE');
      target = await measure('upload', () => upload(request, item));
      cursor = await measure('disconnect', () => events(request, target.job_id));
    } finally { await db.query('ROLLBACK'); }
    await parallel([
      measure('resume', () => events(request, target.job_id, cursor)),
      measure('index_after_unlock', () => indexed(db, target, item)),
    ]);
  }
  // A 50 ms system-wide /proc scan would contend with the server on the same
  // CPU. Read only our processes after each round. Probe the full tree every
  // ten rounds for otherwise unknown children using the existing observer.
  const ticks = Number(execFileSync('getconf', ['CLK_TCK']));
  const page = Number(execFileSync('getconf', ['PAGESIZE']));
  async function resources() {
    const { rows } = await db.query(`SELECT pid,backend_type='client backend' AND pid<>pg_backend_pid() AS app
      FROM pg_stat_activity`);
    const connections = rows.filter(row => row.app).length;
    assert.ok(connections >= 1 && connections <= report.controls.pool);
    async function processStats(pid) {
      const stat = await read('/proc/' + pid + '/stat');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const cpu = fields.slice(11, 15).reduce((sum, field) => sum + Number(field), 0);
      return { cpu_ms: cpu * 1000 / ticks, rss: Number(fields[21]) * page };
    }
    const pg = await processStats(postgres.pid);
    for (const row of rows) {
      const child = await processStats(row.pid).catch(error => {
        if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
      });
      if (child) { pg.cpu_ms += child.cpu_ms; pg.rss += child.rss; }
    }
    return { app: await processStats(app.pid), pg, connections,
      fd: (await readdir('/proc/' + app.pid + '/fd')).length, driver: process.memoryUsage().rss };
  }
  let prior = await resources();
  const start = now();
  report.load_started = new Date().toISOString();
  const lateness = [];
  for (let from = 0; from < seconds; from += 60) {
    const end = Math.min(from + 60, seconds), t0 = now();
    const counts = Object.fromEntries(Object.entries(totals).map(([kind, list]) => [kind, list.length]));
    const points = [], children = [];
    for (let i = from; i < end; i++) {
      stop.signal.throwIfAborted();
      app.alive();
      postgres.alive();
      lateness.push(Math.max(0, now() - start - i * 1000));
      await parallel([readers(i), ...(i % period ? [] : [jobs(i)])]);
      points.push(await resources());
      if ((i + 1) % 10 === 0 || i + 1 === end) {
        const finish = sample(app.pid, postgres.pid);
        const tree = finish().points;
        children.push(Math.max(...tree.map(p => p.application.seen - 1)));
      }
      await wait(Math.max(0, start + (i + 1) * 1000 - now()));
    }
    const current = await resources();
    const window = {
      from, until: end, elapsed_ms: round(now() - t0), samples: points.length,
      app_cpu_ms: current.app.cpu_ms - prior.app.cpu_ms, db_cpu_ms: current.pg.cpu_ms - prior.pg.cpu_ms,
      app_rss_mib: distribution(points.map(p => p.app.rss / 1024 ** 2)),
      db_rss_mib: distribution(points.map(p => p.pg.rss / 1024 ** 2)),
      children: distribution(children),
      driver_peak_mib: round(Math.max(...points.map(p => p.driver)) / 1024 ** 2),
      fd: distribution(points.map(p => p.fd)), connections: distribution(points.map(p => p.connections)),
      measurements_ms: Object.fromEntries(Object.entries(totals).map(([kind, list]) =>
        [kind, distribution(list.slice(counts[kind] ?? 0))])),
    };
    prior = current;
    report.windows.push(window);
    await checkpoint();
    console.log(JSON.stringify({ seconds: end, rss_mib: window.app_rss_mib.p50, fd: window.fd.max,
      connections: window.connections.max, searches: totals.search.length, reconnects: totals.resume.length }));
  }
  const elapsed_ms = now() - start;
  const { rows: [proof] } = await db.query(`SELECT
    (SELECT count(*)::int FROM research_jobs) jobs,
    (SELECT count(*)::int FROM research_job_attempts) attempts,
    (SELECT count(*)::int FROM research_job_attempts WHERE status='succeeded') succeeded,
    (SELECT count(*)::int FROM documents) documents,
    (SELECT count(*)::int FROM source_blocks) blocks,
    (SELECT extract(epoch FROM last_seen_at-created_at)::float8 FROM sessions WHERE user_id=$1) session_touch_s,
    pg_database_size(current_database())::float8 AS database_bytes`, [user]);
  const cycles = Math.ceil(seconds / period);
  assert.equal(proof.jobs, (cycles + 1) * 3);
  assert.equal(proof.documents, cycles + 1);
  assert.equal(proof.blocks, 12 + 2 * cycles);
  assert.equal(proof.attempts, proof.jobs);
  assert.equal(proof.succeeded, proof.jobs);
  assert.ok(proof.session_touch_s >= seconds - 310);
  assert.deepEqual(await indexed(db, doc, articleInput), blocks);
  assert.deepEqual(Object.entries(totals).map(([, list]) => list.length).sort((a, b) => a - b),
    [cycles, cycles, cycles, cycles, seconds, seconds, seconds, seconds, seconds]);
  report.result = {
    elapsed_ms: round(elapsed_ms), scheduled_rounds: seconds, start_lag_ms: distribution(lateness),
    requests: seconds * 5 + cycles * 3, periodic_jobs: cycles * 3, ...proof,
    measurements_ms: Object.fromEntries(Object.entries(totals).map(([kind, list]) => [kind, distribution(list)])),
  };
}

function distribution(data) {
  assert.ok(data.length && data.every(Number.isFinite));
  const sorted = data.toSorted((a, b) => a - b);
  const percentile = p => round(sorted[Math.ceil(p * sorted.length) - 1]);
  return { n: sorted.length, min: round(sorted[0]), p50: percentile(.5), p95: percentile(.95), max: percentile(1) };
}

function failure(error, phase) {
  if (error instanceof AggregateError) return error.errors.forEach(cause => failure(cause, phase));
  if (error instanceof SuppressedError) {
    failure(error.error, phase);
    return failure(error.suppressed, phase);
  }
  report.status = 'failed';
  process.exitCode = 1;
  // Never log error bodies, SQL, URLs, local paths, headers, or session values.
  const detail = { phase, operation: error.operation, kind: error.name, status: error.status,
    code: /^[a-z0-9_]{1,48}$/i.test(error.code ?? '') ? error.code : undefined,
    line: error.stack?.match(/soak-backend\.mjs:(\d+)/)?.[1] };
  report.errors.push(detail);
  console.error(JSON.stringify(detail));
}

const cleanup = new AsyncDisposableStack();
try {
  await checkpoint();
  const tmp = await mkdtemp(join(tmpdir(), 'ferae-soak-'));
  cleanup.defer(async () => {
    await rm(tmp, { recursive: true, force: true });
    report.cleanup.temp_removed = true;
  });
  const backend = await database(tmp, cleanup);
  const api = await service(tmp, cleanup, backend);
  await workload(backend, api);
} catch (error) { failure(error, 'run'); }
try { await cleanup.disposeAsync(); } catch (error) { failure(error, 'cleanup'); }
try {
  assert.deepEqual(await identity(), report.sources);
  stop.signal.throwIfAborted();
  if (!report.errors.length) report.status = 'passed';
} catch (error) { failure(error, 'final'); }
report.completed = new Date().toISOString();
try { await checkpoint(); } finally { await output.close(); }
console.log(JSON.stringify({ status: report.status, cleanup: report.cleanup }));
