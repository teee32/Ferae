// Diagnostics for the synthetic two-project HTTP producer, in its disposable
// child process. No request body, authenticated identity or SQL is retained.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
const elapsed = (start) => +(performance.now() - start).toFixed(3);

function phase(sql) {
  if (typeof sql !== 'string') return 'other';
  if (sql.includes('INSERT INTO research_jobs')) return 'enqueue';
  if (sql.includes('FROM users WHERE id=') && sql.includes('active=true')) return 'actor';
  if (sql.includes('FROM document_revisions WHERE id=')) return 'revision';
  if (sql.includes('FROM documents d WHERE d.id=')) return 'document';
  if (sql.includes('FROM projects p WHERE p.id=')) return 'project';
  return 'other';
}

export function profileUploads(app, pool) {
  const requests = new AsyncLocalStorage();
  const pending = new AsyncLocalStorage();
  const records = [];
  // Authentication is deliberately outside the handler span. The caller
  // numbers its own synthetic requests before the wall-clock load starts.
  app.addHook('preHandler', (request, reply, done) => {
    if (request.method !== 'POST' || request.routeOptions.url !== '/api/v1/documents') return done();
    const start = performance.now();
    const order = Number(request.headers['x-load-order']);
    assert.ok(Number.isInteger(order) && order >= 0 && order < 64);
    const entry = { order, calls: [] };
    records.push(entry);
    reply.raw.once('finish', () => { entry.handler_ms = elapsed(start); });
    requests.run(entry, done);
  });
  const query = pool.query.bind(pool);
  const connect = pool.connect.bind(pool);
  pool.connect = (callback) => {
    const span = pending.getStore();
    if (span && typeof callback === 'function') {
      return connect((...args) => {
        span.call.pool_ms = elapsed(span.start);
        return callback(...args);
      });
    }
    const current = requests.getStore();
    if (!current || callback !== undefined) return connect(callback);
    const start = performance.now();
    return connect().then((client) => {
      current.tx_pool_ms = elapsed(start);
      // pg supplies a new one-shot release function on each checkout.
      const acquired = performance.now();
      const release = client.release;
      client.release = (...args) => {
        current.tx_ms = elapsed(acquired);
        return release.apply(client, args);
      };
      return client;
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
      return result;
    });
  };
  return () => {
    assert.equal(records.length, 64);
    records.sort((a, b) => a.order - b.order);
    for (const [i, row] of records.entries()) {
      assert.equal(row.order, i);
      assert.ok(row.handler_ms > 0 && row.tx_pool_ms >= 0 && row.tx_ms >= 0);
      assert.ok(row.calls.some((c) => c.phase === 'enqueue'));
      assert.ok(row.calls.every((c) => c.total_ms >= c.pool_ms && c.pool_ms >= 0));
    }
    return records;
  };
}
