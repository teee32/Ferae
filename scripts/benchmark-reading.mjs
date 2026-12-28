// Open-loop reader + a different user's real HTTP uploads on a disposable server.
import pg from 'pg';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID, createHash } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';

requireDisposableDatabase();
assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
const origin = 'http://127.0.0.1:4399';
const headers = (token) => ({ cookie: 'ferae_session=' + token, origin });
async function upload(token, project, index, signal) {
  const form = new FormData();
  if (project) form.set('project_id', project);
  form.set('title', 'Reading ' + index);
  form.set(
    'file',
    new Blob(
      [
        Array.from({ length: 100 }, (_, i) => index + ' ' + i + ' ' + 'blade cooling 中文 '.repeat(62) + '\n\n').join(
          '',
        ),
      ],
      { type: 'text/markdown' },
    ),
    'seed.md',
  );
  const res = await fetch(origin + '/api/v1/documents', { method: 'POST', body: form, headers: headers(token), signal });
  assert.equal(res.status, 201);
  return res.json();
}
async function load({ reader, writer, project, doc, browser, background, capacity, browserPhases }) {
  const root = origin + '/api/v1';
  const start = performance.now();
  const requests = [];
  const push = async (i, kind, path, data) => {
    const at = performance.now();
    const response = await fetch(root + path, {
      headers: { ...headers(reader), 'content-type': 'application/json' },
      signal: AbortSignal.timeout(10000),
      ...(data ? { method: 'POST', body: JSON.stringify(data) } : {}),
    });
    const json = await response.json();
    assert.ok(response.ok, kind + ' ' + response.status);
    if (kind === 'blocks' || kind === 'search') assert.ok(json.items.length);
    if (kind === 'position') assert.equal(json.progress, 0.4);
    return { kind, at: Math.round(at - start), ms: +(performance.now() - at).toFixed(2), scheduled: i * 250 };
  };
  const imports = [];
  // The capacity diagnostic fixes BOTH inputs. Build the timers before issuing
  // the first request and measure dispatch drift. Never throttle on completion.
  const fixedUploads = () =>
    Promise.all(Array.from({ length: 120 }, async (_, i) => {
      const scheduled = i * 150;
      await delay(Math.max(0, start + scheduled - performance.now()));
      const at = performance.now();
      await upload(writer, null, i + 1, AbortSignal.timeout(30_000));
      return { scheduled, at: Math.round(at - start), ms: +(performance.now() - at).toFixed(2) };
    }));
  const submit = async () => {
    if (background) for (let i = 1; i <= 120; i++) imports.push((await upload(writer, null, i)).id);
  };
  if (browser) {
    const { chromium } = await import('@playwright/test');
    const driver = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    try {
      const page = await driver.newPage({ viewport: { width: 1440, height: 900 } });
      await page.context().addCookies([{ url: origin, name: 'ferae_session', value: reader }]);
      const uploads = submit();
      const note = await (
        await fetch(root + '/projects/' + project + '/notes', {
          method: 'POST',
          headers: { ...headers(reader), 'content-type': 'application/json' },
          body: JSON.stringify({ title: '书架导航定位笔记', body: 'synthetic' }),
        })
      ).json();
      const t = performance.now(),
        timings = [],
        stages = [];
      const mark = () => {
        if (browserPhases) stages.push(Math.round(performance.now() - t));
      };
      await page.goto(origin + '/#view=search&id=' + project);
      mark();
      await page.getByRole('textbox', { name: '检索内容', exact: true }).fill('书架导航定位笔记');
      mark();
      await page.getByRole('button', { name: '检索', exact: true }).click();
      mark();
      await page.getByRole('button', { name: '打开笔记', exact: true }).click();
      mark();
      const highlight = async () => {
        await page.waitForFunction(
          (id) =>
            getComputedStyle(document.querySelector('#project-note-' + id) ?? document.body).outlineStyle === 'solid',
          note.id,
        );
        assert.equal(
          JSON.parse(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('locator')).note_id,
          note.id,
        );
        timings.push(Math.round(performance.now() - t));
      };
      const shelf = async () => {
        await page
          .getByRole('tablist', { name: '项目模块' })
          .getByRole('tab', { name: '资料', selected: true, exact: true })
          .waitFor();
        await page
          .getByText('Reading 0', { exact: true })
          .first()
          .waitFor({ timeout: 8000 })
          .catch(async (error) => {
            console.error((await page.locator('body').innerText()).slice(0, 600));
            throw error;
          });
        const hash = new URLSearchParams(new URL(page.url()).hash.slice(1));
        assert.equal(hash.get('mode'), 'shelf');
        assert.equal(hash.get('project'), project);
        assert.ok(!hash.has('locator'));
        timings.push(Math.round(performance.now() - t));
      };
      await highlight();
      // Inspect the original document before reloading. Only retain durations
      // and counts, never the URL, body or title. The extraction time is
      // outside the first milestone but included in subsequent navigation.
      const phases = browserPhases ? await page.evaluate(() => {
        const nav = performance.getEntriesByType('navigation')[0];
        const buckets = { api: [], search: [], script: [], other: [] };
        for (const resource of performance.getEntriesByType('resource')) {
          const { pathname } = new URL(resource.name);
          const kind = pathname === '/api/v1/search' ? 'search' :
            pathname.startsWith('/api/') ? 'api' : pathname.endsWith('.js') ? 'script' : 'other';
          buckets[kind].push(Math.round(resource.duration));
        }
        return {
          first_byte: Math.round(nav.responseStart),
          dom_ready: Math.round(nav.domContentLoadedEventEnd),
          load: Math.round(nav.loadEventEnd),
          resources: buckets,
        };
      }) : undefined;
      await page.getByRole('radio', { name: '书架', exact: true }).click();
      await shelf();
      await page.reload();
      await shelf();
      await page.goBack();
      await highlight();
      console.log(JSON.stringify({
        navigation_ms: timings, uploaded: imports.length,
        ...(phases ? { stages, phases } : {}),
      }));
      await uploads;
    } finally {
      await driver.close();
    }
  } else {
    const uploads = capacity ? fixedUploads() : submit();
    for (let i = 0; i < 40; i++) {
      await delay(Math.max(0, start + i * 250 - performance.now()));
      requests.push(
        push(i, 'blocks', '/documents/' + doc + '/blocks?limit=50'),
        push(i, 'position', '/documents/' + doc + '/position'),
        push(i, 'search', '/search?mode=fulltext&q=blade&limit=20'),
        push(i, 'note', '/projects/' + project + '/notes', { title: 'save ' + i, body: 'sample' }),
      );
    }
    const samples = await Promise.all(requests);
    if (capacity) console.log(JSON.stringify({ samples, uploads: await uploads }));
    else {
      console.log(JSON.stringify({ samples }));
      await uploads;
    }
  }
}
async function run() {
  // This optional comparison runs on two integrated checkouts. Never substitute
  // mock tools for a missing or disabled project registry.
  const withProjectTools = process.argv.includes('--project-tools');
  const compiled = process.argv.includes('--compiled');
  const browserPhases = process.argv.includes('--browser-phases');
  if (browserPhases) assert.ok(compiled && process.argv.includes('--browser'));
  const options = process.argv.slice(2).filter((flag) => flag.startsWith('--capacity'));
  let capacity;
  if (options.length) {
    assert.ok(options.length === 1 && /^--capacity=[12]$/.test(options[0]));
    assert.ok(compiled && process.argv.slice(2).every((flag) =>
      [options[0], '--compiled', '--loaded'].includes(flag)), 'Use --capacity=1 or 2 with --compiled --loaded');
    capacity = Number(options[0].split('=')[1]);
  }
  await mkdir('work', { recursive: true });
  const dir = await mkdtemp('work/reading-');
  Object.assign(process.env, {
    PUBLIC_ORIGIN: origin,
    DATA_DIR: dir,
    RUN_WORKER: 'false',
    INDEX_ENRICHMENT_ENABLED: 'true',
  });
  const loadModule = (name) =>
    compiled ? import(`../dist-server/${name}.js`) : import(`../server/${name}.ts`);
  const { db, migrate } = await loadModule('db');
  const { createApp } = await loadModule('app');
  const { hashToken } = await loadModule('auth');
  const { startResearchWorker } = await loadModule('research/worker');
  const executors = withProjectTools ? (await loadModule('handoff/domains')).projectExecutors() : [];
  const tools = executors.filter((item) => item.enabled()).map((item) => item.tool).sort();
  if (withProjectTools) assert.deepEqual(tools, ['markdown_note', 'plot_csv']);
  // Measure from the start of the document-index swap to its COMMIT, independent
  // of the rest of the job. Pool clients are reused and execute one query at a time.
  // Newer indexers combine the same invalidation and block deletion in one CTE.
  const invalidate = 'DELETE FROM document_embedding_indexes';
  const publication_ms = [];
  db.on('connect', (connection) => {
    const query = connection.query.bind(connection);
    let publishing;
    connection.query = (sql, ...args) => {
      if (typeof sql === 'string' && (sql.startsWith(invalidate) || sql.startsWith(`WITH invalidated AS (${invalidate}`)))
        publishing = performance.now();
      const response = query(sql, ...args);
      if (sql === 'ROLLBACK') publishing = undefined;
      if (sql === 'COMMIT' && publishing !== undefined) {
        const start = publishing;
        publishing = undefined;
        return response.then((result) => {
          publication_ms.push(performance.now() - start);
          return result;
        });
      }
      return response;
    };
  });
  const sampler = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await sampler.connect();
  const app = await createApp({ logger: false, executors });
  const profile = process.argv.includes('--diagnose')
    ? (await import('./benchmark-reading-profile.mjs')).profileSearch(app, db)
    : undefined;
  const stops = [];
  try {
    await migrate();
    assert.equal((await db.query('SELECT count(*)::int n FROM users')).rows[0].n, 0);
    const workspace = randomUUID(),
      project = randomUUID(),
      reader = randomUUID(),
      writer = randomUUID();
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'benchmark')", [workspace]);
    for (const token of [reader, writer]) {
      const id = randomUUID();
      await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'reader','owner')", [id, workspace]);
      await db.query(
        "INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
        [randomUUID(), id, hashToken(token)],
      );
      if (token === reader)
        await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'test')", [
          project,
          workspace,
          id,
        ]);
    }
    await app.listen({ port: 4399, host: '127.0.0.1' });
    // Each instance starts the production batch and interactive loops.
    // All instances share one process, one database pool and one processor slot.
    for (let i = 0; i < (capacity ?? 1); i++) stops.push(await startResearchWorker());
    const { id: doc, revision_id: rev } = await upload(reader, project, 0);
    const wait = async (n) => {
      for (let i = 0; i < 1200; i++) {
        if ((await db.query("SELECT count(*)::int n FROM research_jobs WHERE status='succeeded'")).rows[0].n === n)
          return;
        await delay(200);
      }
      throw Error('drain timeout');
    };
    await wait(3);
    await db.query(
      "INSERT INTO reading_positions(user_id,document_id,revision_id,locator,progress) SELECT owner_id,id,current_revision_id,'{}',0.4 FROM documents",
    );
    const snapshot = async () => {
      const rows = (
        await db.query('SELECT id,locator,content_hash FROM source_blocks WHERE revision_id=$1 ORDER BY ordinal', [rev])
      ).rows;
      assert.equal(rows.length, 100);
      return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    };
    const fingerprint = await snapshot();
    publication_ms.length = 0;
    const browser = process.argv.includes('--browser'),
      background = !process.argv.includes('--idle');
    const child = fork(new URL(import.meta.url), ['client']);
    await once(child, 'message');
    const loop = monitorEventLoopDelay({ resolution: 5 });
    let peak = 0,
      waiting = 0;
    const db_samples = {};
    let sample;
    const observe = () => {
      if (sample) return;
      sample = sampler
        .query(
          `SELECT coalesce(wait_event_type,'CPU or runnable') AS category,count(*)::int AS n
        FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND state='active'
        GROUP BY 1`,
        )
        .then(({ rows }) => {
          for (const { category, n } of rows) db_samples[category] = (db_samples[category] ?? 0) + n;
        })
        .finally(() => {
          sample = undefined;
        });
    };
    const monitor = setInterval(observe, 100);
    const timer = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().rss);
      waiting = Math.max(waiting, db.waitingCount);
    }, 25);
    const stats = async () =>
      (
        await db.query(
          'SELECT blk_read_time,blk_write_time,deadlocks FROM pg_stat_database WHERE datname=current_database()',
        )
      ).rows[0];
    const sessions = process.argv.includes('--session-cost')
      ? (await import('./benchmark-reading-profile.mjs')).profileSessions(db, hashToken(reader))
      : undefined;
    const mode = process.argv.find((arg) => arg.startsWith('--schedule='))?.split('=')[1];
    const probe = mode
      ? (await import('./benchmark-reading-profile.mjs')).probeBatch((await loadModule('research/availability')).localQueues.batch, mode)
      : undefined;
    const before = await stats(),
      cpu = process.cpuUsage(),
      io = process.resourceUsage();
    loop.enable();
    const start = performance.now();
    child.send({ reader, writer, project, doc, browser, background, capacity, browserPhases });
    try {
      assert.equal((await once(child, 'exit'))[0], 0);
      const indexed = (await db.query('SELECT count(*)::int n FROM document_indexes')).rows[0].n - 1;
      if (background) await wait(363);
      loop.disable();
      const elapsed_ms = performance.now() - start;
      if (background) assert.equal(publication_ms.length, 120);
      const readAttempts = async () => (
        await db.query(
          `SELECT j.kind,a.status,round(extract(epoch FROM a.started_at-j.created_at)*1000,2)::float8 queue_ms,
        round(extract(epoch FROM a.finished_at-a.started_at)*1000,2)::float8 execution_ms FROM research_jobs j JOIN research_job_attempts a ON a.job_id=j.id WHERE j.revision_id<>$1`,
          [rev],
        )
      ).rows;
      // The legacy worker closes the attempt just after committing the job.
      // The completion clock has stopped. Only repeat this final audit if
      // the running status was visible between the two commits.
      let attempts = await readAttempts();
      const auditStart = performance.now();
      let rechecks = 0;
      while (attempts.some((row) => row.status === 'running')) {
        if (performance.now() - auditStart >= 2000) throw Error('A terminal job still has a running attempt');
        await delay(10);
        attempts = await readAttempts();
        rechecks++;
      }
      if (rechecks) console.error('Final attempt audit rechecks', rechecks);
      assert.ok(attempts.every((row) => row.status === 'succeeded'));
      assert.equal(fingerprint, await snapshot());
      console.log(
        JSON.stringify({
          browser,
          background,
          ...(compiled ? { compiled } : {}),
          ...(capacity ? { workers: stops.length, upload_interval_ms: 150, read_interval_ms: 250 } : {}),
          ...(probe ? { schedule: probe() } : {}),
          ...(withProjectTools ? { tools } : {}),
          ...(profile ? { search_profile: profile() } : {}),
          ...(sessions ? { session_cost: sessions() } : {}),
          elapsed_ms,
          indexed,
          peak,
          waiting,
          loop95: loop.percentile(95) / 1e6,
          loopMax: loop.max / 1e6,
          cpu: process.cpuUsage(cpu),
          publication_ms,
          db_samples,
          fsWrite: process.resourceUsage().fsWrite - io.fsWrite,
          before,
          after: await stats(),
          attempts,
        }),
      );
    } finally {
      clearInterval(timer);
      clearInterval(monitor);
      await sample;
    }
  } finally {
    await Promise.all(stops.map((stop) => stop()));
    await app.close();
    await db.end();
    await sampler.end();
    await rm(dir, { recursive: true, force: true });
  }
}
if (process.argv[2] === 'client') {
  process.send('ready');
  const [input] = await once(process, 'message');
  process.disconnect();
  await load(input);
} else await run();
