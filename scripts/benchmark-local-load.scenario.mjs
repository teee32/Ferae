import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { sha } from './work-client.mjs';
import { assemblyCsv, chunkBytes } from './benchmark-processing-assembly.corpus.mjs';

function stats(data) {
  const sorted = data.toSorted((a, b) => a - b);
  assert.ok(sorted.length && sorted.every(Number.isFinite));
  const p = q => sorted[Math.ceil(q * sorted.length) - 1];
  return { n: sorted.length, p50: p(.5), p95: p(.95), p99: sorted.length >= 100 ? p(.99) : null, max: sorted.at(-1) };
}
function article(name, count, words) {
  const text = Array.from({ length: count }, (_, n) => [name, 'needle' + n.toString().padStart(3, '0'), 'blade cooling 中文 '.repeat(words)].join(' ')).join('\n\n');
  const blob = new Blob([text], { type: 'text/markdown' });
  return { name, count, hash: sha(text), blob };
}

async function csvSource(bytes) {
  const data = assemblyCsv(bytes);
  // The controlled ASCII corpus has one line break per row and no ". "
  // separators. Count evidence boundaries without using the target parser.
  let count = 0;
  for (let start = 0; start < data.length; ++count) {
    const end = Math.min(start + 1800, data.length);
    start = end === data.length ? end : data.lastIndexOf(10, end) + 1;
    assert.ok(start > end - 900);
  }
  return { group: 'csv', data, count, hash: sha(data) };
}
async function uploadCsv(api, project, input, measure, clock) {
  const session = await api.post('/uploads', {
    project_id: project.id, filename: 'capture.csv', byte_size: input.data.length, sha256: input.hash,
  }, randomUUID());
  assert.equal(session.chunk_bytes, chunkBytes);
  const path = '/uploads/' + session.id;
  for (let i = 0; i < session.total_chunks; i++) {
    const chunk = input.data.subarray(i * chunkBytes, (i+1) * chunkBytes);
    await (await api.request(path + '/chunks/' + i, { method: 'PUT', raw: chunk, extra: {
      'content-type': 'application/octet-stream', 'x-chunk-sha256': sha(chunk),
    } })).json();
  }
  return measure('assemble_csv', clock(), async () => {
    const cutoff = performance.now() + 30000;
    let row = await api.post(path + '/complete');
    while (row.status === 'assembling') {
      assert.ok(performance.now() < cutoff, 'No CSV publication receipt');
      await delay(100);
      row = await api.get(path);
    }
    assert.equal(row.status, 'completed', row.error?.code);
    assert.ok(row.result?.revision_id && row.result?.job_id);
    return row.result.revision_id;
  });
}

async function upload(api, project, article) {
  const form = new FormData();
  form.set('project_id', project.id);
  form.set('title', article.name);
  form.set('file', article.blob, article.name + '.md');
  const response = await api.request('/documents', { method: 'POST', raw: form });
  assert.equal(response.status, 201);
  const doc = await response.json();
  assert.ok(doc.id && doc.revision_id && doc.job_id);
  assert.equal(doc.parse_status, 'queued');
  return doc;
}
const position = (doc, version) => ({
  revision_id: doc.revision_id, version, operation_id: randomUUID(), progress: .5,
  locator: { type: 'markdown', start_line: 50 + version % 2, revision_id: doc.revision_id },
});
async function prepare({ projects, sessions, observer, service }) {
  const [reader, second] = sessions('reader');
  const doc = await upload(reader, projects.read, article('Reader', 200, 36));
  const base = '/documents/' + doc.id;
  const path = '/projects/' + projects.read.id;
  const note = await reader.post(path + '/notes', { title: 'Workbench', body: 'Check measurement precision.' });
  const csv = await reader.save({ project_id: projects.read.id, kind: 'csv' }, Buffer.from('x,y\n2,4\n'));
  const selection = [{ artifact_id: csv.artifact_id, version_id: csv.id }];
  await reader.request(path + '/handoff', { method: 'PUT', data: { version: 0, decisions: 'Reviewed', selected: selection, todos: '', suggestions: [] } });
  const thread = await second.post('/threads', { project_id: projects.read.id, title: 'Resume' });
  await service?.prepare(sessions, projects, observer);
  const until = performance.now() + 30000;
  while (true) {
    const { rows } = await observer.query('SELECT status,error_code FROM research_jobs WHERE revision_id=$1', [doc.revision_id]);
    if (rows.length === 3 && rows.every(r => r.status === 'succeeded')) break;
    assert.ok(performance.now() < until && rows.every(r => !r.error_code), JSON.stringify(rows));
    await delay(50);
  }
  const block = (await observer.query('SELECT id FROM source_blocks WHERE revision_id=$1 AND ordinal=90', [doc.revision_id])).rows[0].id;
  let version = (await (await reader.request(base + '/position', { method: 'PUT', data: position(doc, 0) })).json()).version;
  assert.equal(version, 1);
  const search = async query => {
    const page = await reader.get('/search?mode=fulltext&limit=20&q=' + encodeURIComponent(query));
    assert.ok(page.items.length && page.items.every(item => item.title === 'Reader'));
    return page;
  };
  return { seed: doc.revision_id, calls: {
    async first_or_repeat() { assert.equal((await search('blade cooling')).items.length, 20); },
    async fresh(i) {
      const term = 'needle' + i.toString().padStart(3, '0');
      assert.ok((await search(term)).items.some(item => item.text.includes(term)));
    },
    async blocks() {
      const body = await second.get(base + '/blocks?limit=50');
      assert.equal(body.revision_id, doc.revision_id);
      assert.equal(body.items.length, 50);
    },
    async locate() {
      const body = await second.get(base + '/blocks?limit=10&block_id=' + block + '&revision_id=' + doc.revision_id);
      assert.equal(body.revision_id, doc.revision_id);
      assert.ok(body.items.some(b => b.id === block));
    },
    async progress() {
      const body = await reader.get(base + '/position');
      assert.equal(body.revision_id, doc.revision_id);
      assert.equal(body.progress, .5);
      assert.deepEqual(body.conflicts ?? [], []);
    },
    async save() {
      const body = await (await second.request(base + '/position', { method: 'PUT', data: position(doc, version) })).json();
      assert.equal(body.version, ++version);
      assert.equal(body.revision_id, doc.revision_id);
      assert.equal(body.progress, .5);
    },
    async notes() {
      const body = await reader.get(path + '/notes');
      assert.ok(body.items.some(item => item.id === note.id && item.body === note.body));
    },
    async resume() {
      const handoff = await second.get('/threads/' + thread.id + '/handoff');
      assert.deepEqual(handoff.selected, selection);
    },
  } };
}

// A consistent snapshot of the queue, sampled outside the application pool.
const view = "SELECT count(*) FILTER (WHERE status='queued')::int AS queued," +
  "count(*) FILTER (WHERE status='running')::int AS active,count(*) FILTER (WHERE status='succeeded')::int AS done," +
  "count(*) FILTER (WHERE status NOT IN ('queued','running','succeeded'))::int AS failed," +
  "(SELECT count(*)::int FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock') AS blocked " +
  "FROM research_jobs WHERE kind IN ('parse','index_enrichment') AND revision_id<>$1";

// Use durable attempt rows, not the observer interval, for short tasks and slot overlap.
async function verify(db, documents, limit, origin) {
  const ids = [...documents.keys()];
  const rows = (await db.query("SELECT r.id,r.storage_path,r.hash,x.block_count," +
    "(SELECT count(*)::int FROM source_blocks b JOIN source_lexical_indexes l ON l.block_id=b.id WHERE b.revision_id=r.id) AS lexical," +
    "(SELECT count(*)::int FROM document_enrichments e WHERE e.revision_id=r.id AND e.source_fingerprint=x.fingerprint) AS targets " +
    "FROM document_revisions r JOIN document_indexes x ON x.revision_id=r.id WHERE r.id=ANY($1::uuid[])", [ids])).rows;
  assert.equal(rows.length, ids.length);
  for (const row of rows) {
    const expected = documents.get(row.id);
    assert.equal(row.hash, expected.hash);
    assert.equal(sha(await readFile(row.storage_path)), expected.hash);
    assert.equal(row.block_count, expected.count);
    assert.equal(row.lexical, expected.count);
    assert.equal(row.targets, expected.group === 'csv' ? 1 : 2);
  }
  const jobs = (await db.query("SELECT j.revision_id,coalesce(j.payload->>'target',j.kind) AS kind," +
    "EXTRACT(EPOCH FROM a.started_at)*1000 AS begin,EXTRACT(EPOCH FROM a.finished_at)*1000 AS end," +
    "EXTRACT(EPOCH FROM a.started_at-j.created_at)*1000 AS wait FROM research_jobs j JOIN research_job_attempts a " +
    "ON j.id=a.job_id WHERE j.revision_id=ANY($1::uuid[]) AND a.status='succeeded' ORDER BY a.started_at", [ids])).rows;
  assert.equal(jobs.length, [...documents.values()].reduce((n, file) => n + (file.group === 'csv' ? 2 : 3), 0));
  const epoch = Number(jobs[0].begin);
  const offset = epoch - origin;
  const attempts = jobs.map(row => ({
    group: documents.get(row.revision_id).group, kind: row.kind, start_ms: Number(row.begin) - origin,
    end_ms: Number(row.end) - origin, wait_ms: Number(row.wait),
  }));
  const changes = attempts.flatMap(job => [[job.start_ms, 1], [job.end_ms, -1]]).sort(([a,x], [b,y]) => a - b || x - y);
  let active = 0, peak = 0;
  for (const [, step] of changes) { active += step; peak = Math.max(active, peak); }
  assert.equal(active, 0);
  assert.ok(peak <= limit, 'Attempt timeline exceeded the admitted slot cap');
  return { attempts, peak, work_ms: Math.max(...attempts.map(a => a.end_ms)) - offset };
}

export async function scenario(options) {
  const { profile, observer, projects, sessions, start, report, service } = options;
  const { calls, seed } = await prepare(options);
  const groups = ['large', 'small'];
  const writers = sessions('writer');
  const n = profile.smoke ? 6 : 48 * Number(profile.scale);
  const files = { large: Array.from({ length: n }, (_, i) => article('Large' + i, i % 3 ? 160 : 250, 62)),
    small: Array.from({ length: n / 2 }, (_, i) => article('Small' + i, 2, 62)) };
  report.corpus = groups.map(group => ({ group, files: files[group].length,
    digest: sha(files[group].map(f => f.hash).join('')), bytes: files[group].reduce((n, f) => n + f.blob.size, 0) }));
  const csv = profile.csv ? await csvSource(report.csv_bytes) : undefined;
  if (csv) report.corpus.push({ group:'csv', files:1, bytes:report.csv_bytes, digest:csv.hash });
  const expected = n * 1.5 + Number(Boolean(csv));
  const expectedJobs = n * 1.5 * 3 + (csv ? 2 : 0);
  const documents = new Map(), queue = [], requests = [], failures = [];
  Object.assign(report, { queue, requests, failures });
  const finish = await start();
  const probeStart = performance.now();
  const epoch = Number((await observer.query('SELECT EXTRACT(EPOCH FROM clock_timestamp())*1000 AS ms')).rows[0].ms);
  const t0 = performance.now();
  const uncertainty = t0 - probeStart;
  const clock = () => performance.now() - t0;
  const at = t => delay(Math.max(0, t - clock()));
  async function measure(kind, planned, callback) {
    const t = clock();
    try { return await callback(); }
    catch (e) { failures.push({ kind, code: e.code ?? e.name }); throw e; }
    finally { requests.push({ kind, planned, t, ms: clock() - t }); }
  }
  async function produce(group, writer) {
    for (const [index, file] of files[group].entries()) {
      const planned = index * (group === 'large' ? 110 : 211);
      await at(planned);
      const doc = await measure('upload_' + group, planned, () => upload(writer, projects[group], file));
      documents.set(doc.revision_id, { ...file, group });
    }
  }
  async function ingestCsv() {
    if (!csv) return;
    const id = await measure('upload_csv', 0, () => uploadCsv(writers[0], projects.large, csv, measure, clock));
    documents.set(id, csv);
    const { rows: [row] } = await observer.query("SELECT processing_plan->'processors' AS plan, processing_plan->>'assembly' AS route FROM upload_sessions WHERE revision_id=$1", [id]);
    report.csv_plan = row.plan;
    report.csv_route = row.route;
    assert.equal(row.plan.file, profile.csv === 'rust' ? 'rust' : 'legacy');
    if (profile.csv === 'auto') assert.equal(row.route, csv.data.length > chunkBytes ? 'stream' : 'promote');
    for (const key of ['text','structure','epub','pdf_text']) assert.equal(row.plan[key], 'legacy');
  }
  async function navigate() {
    const events = [];
    let saves = Promise.resolve();
    // Preserve all 32 initial bursts. Separate extended trials continue at 1 Hz
    // to cover late lexical work under the same application request limit.
    const ticks = profile.smoke ? 4 : profile.tail || profile.sustain ? 56 : 32;
    for (let i = 0; i < ticks; ++i) {
      const planned = i < 32 ? i * 250 : 8000 + (i - 32) * 1000;
      await at(planned);
      for (const [name, call] of Object.entries(calls)) {
        const kind = name === 'first_or_repeat' ? (i ? 'repeat' : 'first') : name;
        const fire = () => measure(kind, planned, () => call(i));
        // Writes to this single position are causal. Other clients stay open-loop.
        const event = name === 'save' ? saves = saves.then(fire) : fire();
        events.push(event.catch(error => error));
      }
    }
    const errors = (await Promise.all(events)).filter(item => item instanceof Error);
    if (errors.length) throw new AggregateError(errors, 'Reading failures');
  }
  async function monitor() {
    while (true) {
      const t = clock();
      const { rows: [state] } = await observer.query(view, [seed]);
      queue.push({ t, ms: clock() - t, ...state });
      assert.equal(state.failed, 0);
      assert.ok(state.active <= report.budget.batchSlots);
      if (state.done === expectedJobs) return clock();
      assert.ok(clock() < 120000 * Number(profile.scale), 'Import did not settle');
      await delay(150);
    }
  }
  const [complete] = await Promise.all([monitor(), navigate(), ingestCsv(),
    ...groups.map((group, i) => produce(group, writers[i])),
    service?.run(measure, clock, report),
  ]);
  const elapsed = clock();
  await finish(t0);
  assert.equal(documents.size, expected);
  assert.equal(failures.length, 0);
  const { attempts, peak, work_ms } = await verify(observer, documents, report.budget.batchSlots, epoch);
  report.attempts = attempts;
  const waits = Object.groupBy(attempts, row => row.group + '_' + row.kind);
  const latency = data => Object.fromEntries(Object.entries(Object.groupBy(data, r => r.kind)).map(([k, rows]) => [k, stats(rows.map(r => r.ms))]));
  // Offset between the client and the database is bounded by the actual
  // round trip above. Count only requests overlapping a durable attempt
  // for the entire range of possible offsets, independent of sampling.
  const reading = requests.filter(r => r.kind in calls || r.kind === 'repeat' || r.kind === 'first');
  const overlap = reading.filter(r => attempts.some(a => a.start_ms < r.t + r.ms && a.end_ms > r.t + uncertainty));
  assert.ok(overlap.length && queue.some(q => q.active), 'No measured reader overlap with running work');
  if (profile.sustain) {
    assert.equal(reading.length, 56 * 8);
    for (const kind of ['parse', 'structure', 'lexical']) {
      const jobs = attempts.filter(a => a.kind === kind);
      assert.ok(reading.some(r => jobs.some(a => a.start_ms < r.t + r.ms && a.end_ms > r.t + uncertainty)),
        'No confirmed reader overlap with a durable ' + kind + ' attempt');
    }
  }
  if (profile.tail) {
    assert.equal(reading.length, 56 * 8);
    for (const kind of ['parse', 'lexical']) {
      const job = attempts.find(a => a.group === 'csv' && a.kind === kind);
      assert.ok(job && reading.some(r => job.start_ms < r.t + r.ms && job.end_ms > r.t + uncertainty),
        'No measured reader overlap with CSV ' + kind);
    }
  }
  if (service) {
    const tools = report.solver_resources.trees.filter(name => name.startsWith('solver_'));
    const points = report.resources.points.map(p => ({ t: p.elapsed_ms + report.sample_offset_ms,
      live: tools.filter(name => p[name].seen >= 2).length }));
    const concurrent = points.filter(p => p.live && attempts.some(a => a.start_ms < p.t && a.end_ms > p.t + uncertainty));
    const triple = concurrent.filter(p => reading.some(r => r.t <= p.t && p.t < r.t + r.ms));
    report.solver_resources.overlap = {
      peak_programs: Math.max(...points.map(p => p.live)), with_import: concurrent.length,
      with_reading_and_import: triple.length,
    };
    if (!profile.smoke) {
      assert.ok(triple.length, 'No sample with a live solver, an import attempt and an in-flight reader');
      if (report.budget.cpuCores >= 4) assert.ok(points.some(p => p.live >= 2), 'No simultaneous programs');
    }
  }
  report.summary = {
    elapsed_ms: elapsed, imports_observed_ms: complete, durable_window_ms: work_ms, files_per_s: expected * 1000 / complete,
    jobs: attempts.length, peak_running: peak, peak_queued: Math.max(...queue.map(q => q.queued)),
    lock_wait_samples: queue.filter(q => q.blocked).length, observer_sql_ms: stats(queue.map(q => q.ms)),
    waits_ms: Object.fromEntries(Object.entries(waits).map(([k, rows]) => [k, stats(rows.map(r => r.wait_ms))])),
    requests: requests.length, failures: failures.length, overlap: overlap.length,
    clock_uncertainty_ms: uncertainty, overlapping_latency_ms: latency(overlap),
    latency_ms: latency(requests), first_second_ms: latency(requests.filter(r => r.t < 1000)),
    start_lag_ms: stats(requests.map(r => Math.max(0, r.t - r.planned))),
  };
}
