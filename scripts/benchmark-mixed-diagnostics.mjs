// Optional profiling for the disposable mixed-load process only. Never collect
// SQL, parameters, user IDs, credentials or content. These are wall-clock spans
// as seen by Node, including any time before the event loop reads a response.
import { monitorEventLoopDelay } from 'node:perf_hooks';

export function diagnoseMixed(pool) {
  const loop = monitorEventLoopDelay({ resolution: 5 });
  const saves = [];
  const rankings = [];
  const pages = [];
  const documentReads = [];
  const positionReads = [];
  let waiters = 0;
  const timer = setInterval(() => {
    waiters = Math.max(waiters, pool.waitingCount);
  }, 25);
  timer.unref();
  loop.enable();

  // The mixed HTTP fixture only mutates reading positions. Transaction spans
  // are local to one client so concurrent searches do not enter the counts.
  pool.on('connect', (client) => {
    const query = client.query.bind(client);
    let transaction;
    client.query = (sql, ...args) => {
      if (sql === 'BEGIN') transaction = { start: performance.now(), requests: 0, position: false };
      if (transaction) {
        transaction.requests++;
        if (typeof sql === 'string' && sql.includes('INSERT INTO reading_positions')) transaction.position = true;
      }
      const result = query(sql, ...args);
      if (sql === 'ROLLBACK') transaction = undefined;
      if (sql !== 'COMMIT' || !transaction) return result;
      const { start, requests, position } = transaction;
      transaction = undefined;
      if (!position) return result;
      return result.then((value) => {
        saves.push({ requests, ms: +(performance.now() - start).toFixed(2) });
        return value;
      });
    };
  });
  const query = pool.query.bind(pool);
  pool.query = (sql, ...args) => {
    const target =
      typeof sql !== 'string'
        ? null
        : sql.includes('ts_rank_cd(b.search_vector')
          ? rankings
          : sql.includes('WITH ORDINALITY h(id,score,n)')
            ? pages
            : sql.includes('AS can_reparse')
              ? documentReads
              : sql.includes('FROM reading_position_conflicts c WHERE c.user_id=p.user_id')
                ? positionReads
                : null;
    if (!target) return query(sql, ...args);
    const start = performance.now();
    return query(sql, ...args).then((value) => {
      target.push(+(performance.now() - start).toFixed(2));
      return value;
    });
  };
  return () => {
    loop.disable();
    clearInterval(timer);
    return {
      loop_p95_ms: loop.percentile(95) / 1e6,
      loop_max_ms: loop.max / 1e6,
      peak_pool_waiters: waiters,
      position_transactions: saves,
      keyword_query_ms: rankings,
      keyword_page_ms: pages,
      document_query_ms: documentReads,
      position_query_ms: positionReads,
    };
  };
}
