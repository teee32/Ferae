// Synthetic project-fairness benchmark only. Never retain SQL, parameters, identifiers, URLs, bodies or absolute clocks.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';

function kind(sql) {
  if (typeof sql !== 'string') return 'other';
  if (sql.startsWith('WITH candidate AS') && sql.includes('SKIP LOCKED')) {
    if (sql.includes('FROM research_jobs r') && sql.includes('UPDATE research_jobs j')) return 'claim';
    if (sql.includes('FROM pdf_render_requests')) return 'pdf.claim';
  }
  if (sql.startsWith('WITH renewed AS') && sql.includes('UPDATE research_jobs SET lease_until=') &&
      sql.includes('FROM renewed j')) return 'renew.access';
  if (sql.startsWith('UPDATE research_jobs SET lease_until=')) return 'heartbeat';
  if (sql.includes('AS can_reparse FROM documents d WHERE d.id=')) return 'document';
  if (sql === 'SELECT id FROM document_revisions WHERE id=$1 AND document_id=$2') return 'revision';
  if (sql.includes('END AS parser_access')) return 'cancel.scope';
  if (sql.startsWith('WITH cancelled AS')) return 'cancel.write';
  if (sql.startsWith('WITH finished AS')) return 'finish';
  if (sql.startsWith('SELECT hash FROM document_revisions')) return 'source.hash';
  if (sql.startsWith('UPDATE research_jobs SET progress=')) return 'progress';
  if (sql.startsWith('CREATE TEMP TABLE processing_source_blocks')) return 'stage.open';
  if (sql.startsWith('INSERT INTO processing_source_blocks')) return 'stage.insert';
  if (sql.startsWith('SELECT count(*) FROM processing_source_blocks')) return 'stage.check';
  if (sql.includes('FROM research_jobs WHERE id=$1 AND lease_owner=$2')) return 'publish.fence';
  if (sql.includes('FOR SHARE')) return 'publish.access';
  if (sql.startsWith('SELECT d.format FROM document_revisions')) return 'publish.revision';
  if (sql.includes('INSERT INTO research_jobs')) return 'enqueue';
  if (['BEGIN','COMMIT','ROLLBACK'].includes(sql)) return sql;
  return 'other';
}

export function probeLease(app, pool) {
  const actor = new AsyncLocalStorage();
  const spans = [], requests = { upload: 0, cancel: 0 };
  let start, end, seq = 0, stage = 'idle';
  // Never let a failed measurement assertion change the application's SQL path.
  let unexpectedClaim = false;
  const now = () => +(performance.now() - start).toFixed(3);
  const emit = app.server.emit;
  app.server.emit = function (event, ...args) {
    if (event === 'request' && args[0].method === 'POST') {
      const url = args[0].url;
      const who = url === '/api/v1/documents' ? 'upload' : /^\/api\/v1\/jobs\/[^/]+\/cancel$/.test(url) ? 'cancel' : null;
      if (who) {
        requests[who]++;
        return actor.run(who, () => emit.call(this, event, ...args));
      }
    }
    return emit.call(this, event, ...args);
  };

  function watch(client, row) {
    row.get = now();
    const release = client.release, query = client.query;
    client.release = function (...args) {
      row.end = now();
      client.query = query;
      return release.apply(client, args);
    };
    client.query = function (sql, ...args) {
      const phase = kind(sql);
      if (phase === 'claim') {
        const queue = args[0]?.[1];
        if (queue === 'batch' || queue === 'interactive') row.who = queue;
        else unexpectedClaim = true;
        row.parse = 0;
        row.stage = 'claim';
      }
      const call = { phase, at: now() };
      row.sql.push(call);
      const finish = (error, result) => {
        call.end = now();
        if (error) { call.failed = true; return; }
        if (phase === 'claim' && result.rows[0]) {
          if (row.who !== 'batch' || result.rows[0].kind !== 'parse') unexpectedClaim = true;
          row.parse = ++seq;
          stage = 'entry';
        }
        if (row.who !== 'worker') return;
        if (phase === 'source.hash') stage = 'prepare';
        if (phase === 'stage.open') stage = 'staging';
        if (phase === 'stage.check') stage = 'prepublish';
        if (phase === 'publish.fence') stage = 'publishing';
        if (phase === 'COMMIT') stage = 'exit';
        if ((phase === 'heartbeat' || phase === 'renew.access') && !result.rowCount) call.lost = true;
      };
      const cb = args.at(-1);
      if (typeof cb === 'function') {
        args[args.length - 1] = function (err, result, ...rest) {
          finish(err, result);
          return cb.call(this, err, result, ...rest);
        };
      }
      const value = query.call(this, sql, ...args);
      // Keep the original promise and its release semantics for explicit transactions.
      if (typeof cb !== 'function') value.then(result => finish(null, result), error => finish(error));
      return value;
    };
    return client;
  }

  // A Promise checkout is an explicit transaction. pg-pool's query() calls connect(cb).
  // Observe exactly one access to the pool per checkout, even for a many-statement transaction.
  const connect = pool.connect;
  pool.connect = function (callback) {
    if (end !== undefined) return connect.call(this, callback);
    const who = actor.getStore() ?? 'driver';
    const row = { who, parse: who === 'worker' ? seq : 0, stage: who === 'worker' ? stage : 'none',
      tx: typeof callback !== 'function', at: now(), queued: pool.waitingCount, sql: [] };
    spans.push(row);
    if (!row.tx) return connect.call(this, (error, client, done) => {
      if (client) watch(client, row);
      return callback(error, client, done);
    });
    const value = connect.call(this);
    value.then(client => watch(client, row), () => { row.failed = true; });
    return value;
  };

  return {
    begin(t, run) { start = t; return actor.run('worker', run); },
    stop() { end = now(); },
    data() {
      assert.ok(!unexpectedClaim);
      assert.equal(seq, 64);
      assert.deepEqual(requests, { upload: 64, cancel: 1 });
      return { end, requests, spans };
    },
  };
}
