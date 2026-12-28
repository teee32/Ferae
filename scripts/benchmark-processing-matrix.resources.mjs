// The observer runs in the parent, outside the application and database trees.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';

const ticks = Number(execFileSync('getconf', ['CLK_TCK']));
const ioFields = ['read_bytes', 'write_bytes', 'cancelled_write_bytes', 'rchar', 'wchar', 'syscr', 'syscw'];
const read = file => {
  try { return readFileSync(file, 'utf8'); }
  catch (error) { if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) return null; throw error; }
};
function processes() {
  const table = [];
  // /proc/pid/task/tid/children is optional, even on Linux.
  for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    const stat = read('/proc/' + pid + '/stat');
    if (!stat) continue;
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    table.push({
      pid: Number(pid), parent: Number(fields[1]), key: pid + '/' + fields[19],
      cpu_ms: (Number(fields[11]) + Number(fields[12])) * 1000 / ticks,
    });
  }
  return table;
}

export function postmaster(backendPid) {
  const pid = processes().find(p => p.pid === backendPid)?.parent;
  assert.ok(pid > 1 && read('/proc/' + pid + '/comm')?.trim() === 'postgres',
    'Use a dedicated local PostgreSQL instance visible in the same PID namespace');
  return pid;
}

// Extra trees may restart or be reparented. Sample disjoint descendants
// using a fresh list of roots on each tick; empty optional trees are valid.
export function sample(app, postgres, worker, extra = {}, start = performance.now()) {
  const first = new Map(), latest = new Map(), points = [];
  const roots = { application: app, database: postgres };
  for (const name of Object.keys(extra)) assert.ok(!(name in roots) && name !== 'rust');
  let timer, problem;
  function snapshot() {
    const table = processes();
    const point = { elapsed_ms: performance.now() - start, rust: { rss: 0, seen: 0 } };
    const dynamic = Object.fromEntries(Object.entries(extra).map(([key, resolve]) => [key, resolve(table)]));
    const all = { ...roots, ...dynamic };
    const boundaries = new Set(Object.values(all));
    for (const [tree, pid] of Object.entries(all)) {
      const members = new Set(pid ? [pid] : []);
      let size;
      do {
        size = members.size;
        for (const p of table) if (members.has(p.parent) && !boundaries.has(p.pid)) members.add(p.pid);
      } while (members.size > size);
      let rss = 0, seen = 0;
      for (const p of table) {
        if (!members.has(p.pid)) continue;
        const kb = Number(read('/proc/' + p.pid + '/status')?.match(/^VmRSS:\s+(\d+)/m)?.[1]);
        if (!kb) continue; // Exited between reads.
        rss += kb * 1024;
        seen++;
        const io = Object.fromEntries((read('/proc/' + p.pid + '/io') ?? '').trim().split('\n')
          .filter(Boolean).map(line => line.split(': ')));
        let rust = latest.get(p.key)?.rust;
        if (rust === undefined && tree === 'application' && worker) {
          try { rust = readlinkSync('/proc/' + p.pid + '/exe') === worker; }
          catch (error) { if (!['ESRCH', 'ENOENT'].includes(error.code)) throw error; }
        }
        if (rust) { point.rust.rss += kb * 1024; point.rust.seen++; }
        const row = { tree, cpu_ms: p.cpu_ms, rust };
        for (const field of ioFields) row[field] = io[field] === undefined ? null : Number(io[field]);
        if (!points.length) first.set(p.key, row);
        latest.set(p.key, row);
      }
      if (tree in roots) assert.ok(rss && seen, 'Missing process-tree sample for ' + tree);
      point[tree] = { rss, seen };
    }
    points.push(point);
  }
  snapshot();
  const intervalMs = 50;
  timer = setInterval(() => {
    try { snapshot(); }
    catch (error) { clearInterval(timer); problem = error; }
  }, intervalMs);
  return () => {
    clearInterval(timer);
    if (problem) throw problem;
    snapshot();
    const summary = { interval_ms: intervalMs, samples: points.length, window_ms: performance.now() - start };
    for (const tree of [...Object.keys(roots), ...Object.keys(extra), 'rust']) {
      const observed = [...latest].filter(([, row]) => tree === 'rust' ? row.rust : row.tree === tree);
      const totals = {};
      for (const field of ['cpu_ms', ...ioFields]) {
        totals[field] = observed.some(([key, row]) => row[field] === null || first.get(key)?.[field] === null)
          ? null : observed.reduce((total, [key, row]) => total + row[field] - (first.get(key)?.[field] ?? 0), 0);
      }
      summary[tree] = { ...totals, observed: observed.length, peak_rss: Math.max(...points.map(p => p[tree].rss)) };
    }
    return { ...summary, points };
  };
}
