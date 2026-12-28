// Measure the real deterministic renderer, with separate runs and fresh publications.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sha } from './work-client.mjs';

function summarize(rows) {
  const distribution = field => {
    const sorted = rows.map(row => row[field]).sort((a,b) => a - b);
    assert.ok(sorted.length && sorted.every(Number.isFinite));
    const p = q => sorted[Math.ceil(q*sorted.length)-1];
    return { n: rows.length, p50: p(.5), p95: p(.95), p99: rows.length >= 100 ? p(.99) : null };
  };
  return {
    elapsed_ms: distribution('elapsed_ms'), server_ms: distribution('server_ms'),
    execution_ms: distribution('execution_ms'), publication_ms: distribution('publication_ms'),
    renders: rows.reduce((total,row) => total + row.tool_calls, 0),
  };
}

export async function charts({ profile, observer, sessions, projects, start, report }) {
  const [writer, other] = sessions('reader');
  const enabled = profile.chart !== '0';
  const samples = profile.smoke ? 2 : 24;
  const project_id = projects.read.id;
  const text = 'sample,pressure\n' + Array.from({length:2000}, (_, i) =>
    'Blade ' + (i+1) + ',' + (500 + i%37)).join('\n') + '\n';
  const before = await writer.save({ project_id, kind:'csv' }, Buffer.from(text));
  const after = await writer.save({
    project_id, kind:'csv', artifact_id:before.artifact_id, expected_version_id:before.id,
  }, Buffer.from(text.replace('Blade 1,500','Blade 1,700')));
  assert.equal(after.parent_id, before.id);
  const rows = [], seen = new Set();
  report.charts = rows;
  report.sources = [before.sha256, after.sha256];
  const finish = await start();
  async function execute(api, csv, mode, cached) {
    const payload = { project_id, version:'1', environment:'local', tool:'plot_csv',
      kind:'svg', input_version_ids:[csv.id] };
    const key = randomUUID(), t = performance.now();
    const job = await api.submit(payload, key);
    const events = await Array.fromAsync(other.watch(job.id, '', AbortSignal.timeout(15000)));
    const snapshot = events.at(-1);
    assert.equal(snapshot.status, 'succeeded', snapshot.error_code);
    const output = snapshot.result.version_id;
    const body = Buffer.from(await (await api.content(output)).arrayBuffer());
    const elapsed_ms = performance.now() - t;
    assert.equal(snapshot.tool_calls, cached ? 0 : 1);
    assert.ok(!seen.has(output));
    seen.add(output);
    const version = await api.version(output);
    assert.deepEqual(version.input_version_ids, [csv.id]);
    assert.equal(version.run_id, job.id);
    assert.equal(version.sha256, sha(body));
    assert.match(body.toString(), /<polyline/);
    assert.equal((await writer.submit(payload, key)).result.version_id, output);
    const state = (await observer.query("SELECT extract(epoch FROM updated_at - created_at)::float8*1000 AS elapsed FROM research_jobs WHERE id=$1 AND status='succeeded'", [job.id])).rows[0];
    rows.push({ mode, elapsed_ms, server_ms:state.elapsed, execution_ms:snapshot.execution_ms,
      publication_ms:snapshot.publication_ms, bytes:body.length, sha256:version.sha256, tool_calls:snapshot.tool_calls });
    return { id:output, hash:version.sha256 };
  }
  // New requests on a second authenticated connection can reuse only the
  // deterministic computation. Every call must still get a distinct run and version.
  const first = await execute(writer, before, 'cold', false);
  for (let i=0; i<samples; i++) {
    assert.equal((await execute(i%2 ? writer : other, before, 'repeat', enabled)).hash, first.hash);
  }
  const next = await execute(other, after, 'changed', false);
  assert.notEqual(next.hash, first.hash);
  assert.equal((await execute(writer, after, 'changed_repeat', enabled)).hash, next.hash);
  assert.equal(sha(Buffer.from(await (await other.content(first.id)).arrayBuffer())), first.hash);
  await finish();
  const repeated = rows.filter(r => r.mode === 'repeat');
  assert.equal(seen.size, samples + 3);
  report.summary = { samples:rows.length, unique_versions:seen.size, repeat:summarize(repeated),
    cold_and_changed:summarize(rows.filter(r => ['cold','changed'].includes(r.mode))), failures:0 };
}
