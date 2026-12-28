// Local diagnostic child only. Discard V8's URLs, function bodies and raw stacks.
import assert from 'node:assert/strict';
import { Session } from 'node:inspector/promises';

function frame({ url, functionName }) {
  if (!url) {
    if (functionName === '(idle)') return 'idle';
    if (functionName === '(garbage collector)') return 'gc';
    return 'runtime';
  }
  if (url.startsWith('node:')) return 'node';
  const dependency = url.match(/\/node_modules\/((?:@[a-z0-9_-]+\/)?[a-z0-9_-]+)\//u);
  if (dependency) return 'package/' + dependency[1];
  const path = url.match(/\/(?:dist-server|server)\/([a-z0-9_-]+(?:\/[a-z0-9_-]+)*)\.[jt]s(?:[?#].*)?$/u);
  if (!path) return 'other';
  const name = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/u.test(functionName) ? '#' + functionName : '';
  return 'application/' + path[1] + name;
}

// Summarize sample counts only. A long scheduling gap is not evidence that
// the frame observed just before or after the gap consumed all that time.
export function summarizeStalls({ nodes, samples, timeDeltas, startTime, endTime }, originUs, stalls) {
  assert.equal(samples.length, timeDeltas.length);
  const parent = new Map(), roles = new Map();
  for (const { id, callFrame, children } of nodes) {
    roles.set(id, frame(callFrame));
    for (const child of children ?? []) parent.set(child, id);
  }
  const stack = new Map();
  function classify(id) {
    if (!stack.has(id)) {
      const leaf = roles.get(id);
      let owner;
      for (let n = id; n !== undefined; n = parent.get(n)) {
        const role = roles.get(n);
        if (role?.startsWith('application/')) { owner = role; break; }
      }
      stack.set(id, { leaf, owner: owner ?? leaf });
    }
    return stack.get(id);
  }
  let t = startTime;
  const points = samples.map((id, i) => {
    t += timeDeltas[i];
    return { id, ms: (t - originUs) / 1000 };
  }).sort((a,b) => a.ms - b.ms);
  let offset = 0, last = -Infinity;
  const windows = stalls.map(({ t, interval_ms }) => {
    assert.ok(t >= last - 1e-6);
    last = t + interval_ms;
    const leaves = new Map(), owners = new Map();
    let n = 0, gap = 0, at = t;
    while (offset < points.length && points[offset].ms < last) {
      const { id, ms } = points[offset++];
      if (ms < t) continue;
      const { leaf, owner } = classify(id);
      n++;
      leaves.set(leaf, (leaves.get(leaf) ?? 0) + 1);
      owners.set(owner, (owners.get(owner) ?? 0) + 1);
      gap = Math.max(gap, ms - at);
      at = ms;
    }
    return { t, interval_ms, n, max_gap_ms: Math.max(gap, last - at),
      leaf: Object.fromEntries(leaves), owner: Object.fromEntries(owners) };
  });
  return { samples: samples.length, start_ms: (startTime - originUs) / 1000,
    end_ms: (endTime - originUs) / 1000, windows };
}

const ticks = () => Number(process.hrtime.bigint()) / 1000;

export async function startProfiler() {
  const session = new Session();
  session.connect();
  await session.post('Profiler.enable');
  await session.post('Profiler.setSamplingInterval', { interval: 1000 });
  const before = ticks();
  await session.post('Profiler.start');
  const after = ticks();
  return async (at, stalls) => {
    try {
      const lower = ticks();
      const elapsedUs = (performance.now() - at) * 1000;
      const upper = ticks();
      const { profile } = await session.post('Profiler.stop');
      assert.ok(profile.startTime >= before - 1 && profile.startTime <= after + 1,
        'V8 and the local high resolution timer must use the same monotonic clock');
      return { alignment_width_us: upper - lower,
        ...summarizeStalls(profile, (lower + upper) / 2 - elapsedUs, stalls) };
    } finally { session.disconnect(); }
  };
}
