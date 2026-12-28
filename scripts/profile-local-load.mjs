// Optional instrumentation for the disposable mixed-load child only. Promises
// and pg-pool callbacks may resolve in a different connection's async context.
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

function route({ url, method }) {
  const path = url.split('?', 1)[0];
  if (path.endsWith('/search')) return 'search';
  if (path.endsWith('/blocks')) return url.includes('block_id=') ? 'locate' : 'blocks';
  if (path.endsWith('/position')) return method === 'PUT' ? 'save' : 'progress';
  if (path.endsWith('/notes')) return 'notes';
  if (path.endsWith('/handoff')) return 'handoff';
  if (path.endsWith('/documents')) return 'upload';
  return 'other';
}

function category(statement) {
  const sql = statement?.text ?? statement;
  if (typeof sql !== 'string') return 'other';
  if (/\b(?:update|from) sessions\b/i.test(sql)) return 'session';
  if (/skip\s+locked/i.test(sql)) {
    if (/\bresearch_jobs\b/i.test(sql) && /for\s+update\s+of\s+r\s+skip\s+locked/i.test(sql)) return 'claim';
    if (/for\s+share\b/i.test(sql)) return 'reconcile';
    return 'other-skip-locked';
  }
  if (/^commit/i.test(sql)) return 'commit';
  if (/^begin/i.test(sql)) return 'begin';
  if (/\bsource_blocks\b/i.test(sql)) return 'blocks';
  if (/\bproject_members\b/i.test(sql)) return 'membership';
  if (/\bresearch_jobs\b/i.test(sql)) return 'jobs';
  if (/\bread(?:ing)?_positions\b/i.test(sql)) return 'position';
  if (/\bdocument_revisions\b/i.test(sql)) return 'revision';
  return 'other';
}

// Use the target's pg module even when the driver is in a different checkout.
// Linux per-thread counters. The running and runnable fields are nanoseconds.
// A sleeping event loop is not in runnable wait. Do not attribute shared
// cgroup counters to this process.
function schedulerState() {
  const [running, waiting, slices] = readFileSync('/proc/thread-self/schedstat', 'utf8')
    .trim().split(/\s+/u).map(Number);
  return { running, waiting, slices };
}

export function profileLocalLoad(server, db, start, samples = false) {
  const pg = createRequire(resolve('package.json'))('pg');
  const local = new AsyncLocalStorage();
  const requests = [], operations = [], stalls = [];
  let dropped = 0;
  const clock = () => performance.now() - start;
  const emit = server.emit;
  server.emit = function (name, ...args) {
    if (name !== 'request') return emit.call(this, name, ...args);
    const [request, response] = args;
    const record = { id: requests.length, route: route(request), t: clock() };
    requests.push(record);
    response.once('finish', () => {
      record.ms = clock() - record.t;
      record.status = response.statusCode;
    });
    return local.run(record, () => emit.call(this, name, ...args));
  };
  function observe(target, key) {
    const original = target[key];
    target[key] = function (...args) {
      const owner = local.getStore();
      const id = owner && owner.ms === undefined ? owner.id : null;
      const op = key === 'connect' ? 'pool' : category(args[0]);
      const t = clock();
      const finish = () => {
        if (operations.length >= 50_000) { dropped++; return; }
        operations.push({ id, op, t, ms: clock() - t });
      };
      const callback = args.at(-1);
      if (typeof callback === 'function') {
        args[args.length - 1] = function (...result) {
          finish();
          return local.run(owner, () => callback.apply(this, result));
        };
      }
      let result;
      try { result = original.apply(this, args); }
      catch (error) { finish(); throw error; }
      if (typeof callback === 'function') return result;
      if (typeof result?.finally === 'function') return result.finally(finish);
      finish();
      return result;
    };
    return () => { target[key] = original; };
  }
  const restorePool = observe(db, 'connect');
  const restoreQuery = observe(pg.Client.prototype, 'query');
  let previous = samples ? schedulerState() : null;
  let t = clock();
  const probe = setInterval(() => {
    const next = samples ? schedulerState() : null;
    const end = clock();
    if (end - t >= 25) {
      const stall = { t, interval_ms: end - t, pool_waiting: db.waitingCount };
      if (next) stall.thread = {
        running_ms: (next.running - previous.running) / 1e6,
        runnable_wait_ms: (next.waiting - previous.waiting) / 1e6,
        slices: next.slices - previous.slices,
      };
      stalls.push(stall);
    }
    t = end;
    previous = next;
  }, 10);
  return () => {
    clearInterval(probe);
    server.emit = emit;
    restorePool();
    restoreQuery();
    local.disable();
    return { requests, operations, stalls, dropped };
  };
}
