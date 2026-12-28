// Optional instrumentation of the synthetic HTTP search only. Do not store
// SQL text, parameters, paths, identifiers, tokens or returned content.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';

const elapsed = (start) => +(performance.now() - start).toFixed(3);
function phase(sql) {
  if (typeof sql !== 'string') return 'other';
  if (sql.includes('FROM project_notes n JOIN scope')) return 'project_notes';
  if (sql.includes('FROM annotations a JOIN documents')) return 'annotations';
  if (sql.includes('ts_rank_cd(b.search_vector')) return 'rank';
  if (sql.includes('WITH ORDINALITY h(id,score,n)')) return 'page';
  if (sql.includes('WITH RECURSIVE archived_tree')) return 'scope';
  return 'other';
}

export function profileSearch(app, pool) {
  const requests = new AsyncLocalStorage();
  const pending = new AsyncLocalStorage();
  const records = [];
  // Start after the existing onRequest session checks. Requests to other
  // endpoints run concurrently on the same pool and are excluded.
  app.addHook('preHandler', (request, reply, done) => {
    if (request.routeOptions.url !== '/api/v1/search') return done();
    const start = performance.now();
    const entry = { calls: [] };
    records.push(entry);
    reply.raw.once('finish', () => {
      entry.handler_ms = elapsed(start);
    });
    requests.run(entry, done);
  });
  const query = pool.query.bind(pool);
  const connect = pool.connect.bind(pool);
  pool.connect = (callback) => {
    const span = pending.getStore();
    if (!span || typeof callback !== 'function') return connect(callback);
    return connect((...args) => {
      span.call.pool_ms = elapsed(span.start);
      return callback(...args);
    });
  };
  pool.query = (sql, ...args) => {
    const current = requests.getStore();
    if (!current) return query(sql, ...args);
    const start = performance.now();
    const call = { phase: phase(sql) };
    current.calls.push(call);
    return pending.run({ call, start }, () => query(sql, ...args)).then((result) => {
      call.total_ms = elapsed(start);
      call.rows = result.rowCount;
      return result;
    });
  };
  return () => {
    assert.equal(records.length, 40);
    for (const row of records) {
      assert.ok(row.handler_ms > 0 && row.calls.length);
      assert.ok(row.calls.every((c) => c.total_ms >= c.pool_ms && c.pool_ms >= 0));
    }
    return records;
  };
}

// Count the cost of validating the synthetic sessions independently of
// searching. Report labels and timings only, without cookies or session IDs.
export function profileSessions(pool, readerDigest) {
  const records = [];
  const query = pool.query.bind(pool);
  let readerSession;
  pool.query = (sql, ...args) => {
    const start = performance.now();
    const result = query(sql, ...args);
    if (typeof sql !== 'string') return result;
    const lookup = sql.includes('FROM sessions s JOIN users u') && sql.includes('s.token_hash=$1');
    const touch = sql.startsWith('UPDATE sessions SET last_seen_at=');
    if (!lookup && !touch) return result;
    return result.then((value) => {
      const reader = lookup ? args[0][0] === readerDigest : args[0][0] === readerSession;
      if (lookup && reader) readerSession = value.rows[0].session_id;
      records.push({ reader, lookup, ms: elapsed(start), rows: value.rowCount });
      return value;
    });
  };
  return () => {
    assert.equal(records.filter((r) => r.reader && r.lookup).length, 160);
    assert.ok(records.every((r) => (r.lookup ? r.rows === 1 : r.rows === 0)));
    return records;
  };
}

// Run only in the isolated benchmark process, after the fixture is indexed.
// The control ignores local hints without changing SQL, polling or leases.
// Coalescing delays only the first hint in an interval, never all subsequent work.
export function probeBatch(batch, mode) {
  assert.ok(['immediate', 'poll', 'coalesce'].includes(mode));
  const original = batch.notify;
  const start = performance.now();
  const summary = { mode, hints: 0, wakes: 0, first_hint_ms: null, first_wake_ms: null };
  let timer;
  function wake() {
    timer = undefined;
    summary.wakes++;
    summary.first_wake_ms ??= elapsed(start);
    original.call(batch);
  }
  batch.notify = () => {
    summary.hints++;
    summary.first_hint_ms ??= elapsed(start);
    if (mode === 'immediate') wake();
    else if (mode === 'coalesce') timer ??= setTimeout(wake, 75);
  };
  return () => {
    clearTimeout(timer);
    batch.notify = original;
    assert.ok(summary.hints > 0);
    assert.equal(summary.wakes === 0, mode === 'poll');
    return summary;
  };
}
