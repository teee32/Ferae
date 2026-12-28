// Linux, Node 24, PostgreSQL 17 with pgvector and pg_trgm on PATH.
// node --import tsx scripts/benchmark-memory.mjs --profile solo --max 100 --samples 8
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { disposable } from './fixtures/memory-bench-cluster.mjs';
import { environment, explain, measure, report, spaceUsed } from './fixtures/memory-bench-metrics.mjs';
import { invalidate, prompts, quality, ranking } from './fixtures/memory-bench-quality.mjs';
import { chatMeasure, soak, sources, workerLoad } from './fixtures/memory-bench-load.mjs';
import { attachTrace } from './fixtures/memory-bench-trace.mjs';

const sizes = [100, 1000, 10_000, 100_000];
let values;
try {
  ({ values } = parseArgs({ options: {
    profile: { type: 'string', default: 'solo' }, max: { type: 'string', default: '100000' },
    samples: { type: 'string', default: '64' }, workload: { type: 'string', default: 'matrix' },
    minutes: { type: 'string', default: '10' }, 'serial-plans': { type: 'boolean' },
    'pending-per-member': { type: 'string' },
  } }));
} catch {
  // Unknown command-line values may be connection strings.
  console.error('Unsupported benchmark argument. See docs/architecture/memory-performance.md');
  process.exit(1);
}
const { profile, workload } = values;
const samples = Number(values.samples), max = Number(values.max), minutes = Number(values.minutes);
assert.ok(['solo', 'team'].includes(profile) && sizes.includes(max));
assert.ok(samples >= 8 && samples <= 256 && samples % 8 === 0);
const compare = ['previous', 'fresh', 'enabled'].includes(workload);
const tracing = workload === 'worker-trace';
const worker = tracing || workload === 'worker';
const pending = Number(values['pending-per-member']);
if (tracing) assert.ok(profile === 'team' && max === 100_000 && [8, 32, 256, 448].includes(pending));
else assert.ok(values['pending-per-member'] === undefined);
assert.ok(((compare || workload === 'prompts') && profile === 'solo')
  || worker || ['matrix', 'soak', 'sources', 'ranking', 'vectors'].includes(workload));
assert.ok(Number.isInteger(minutes) && minutes >= 1 && minutes <= 30);
const key = row => row.id + '/' + row.version;
function sourceDigest() {
  const hash = createHash('sha256');
  const files = [
    ...readdirSync('server/memory').filter(file => file.endsWith('.ts')).map(file => 'server/memory/' + file),
    ...readdirSync('server/migrations').filter(file => /^07[1-9]-.*memory.*\.sql$/u.test(file))
      .map(file => 'server/migrations/' + file),
    ...['worker', 'text', 'threads-context', 'conversations'].map(name => 'server/research/' + name + '.ts'),
  ];
  for (const file of files.sort()) hash.update(file + '\0').update(readFileSync(file)).update('\0');
  return hash.digest('hex');
}

async function recall(lab, mode, concurrency, q = mode === 'semantic' ? '冷却' : 'cooling') {
  const semantic = mode !== 'fulltext';
  const result = await measure(lab, mode + '/' + q, concurrency, samples, async i => {
    const { actor, scope, target } = lab.cases[i % lab.cases.length];
    const response = await actor.request('POST', 'memory/recall', {
      ...scope, q, mode, provider_revision_id: semantic ? lab.embedding.id : undefined,
    });
    assert.equal(response.mode, mode);
    assert.equal(response.tokens, response.items.reduce((n, hit) => n + hit.tokens, 0));
    assert.ok(response.tokens > 0 && response.tokens <= actor.settings.token_budget);
    const rows = response.items.map(hit => hit.item);
    if (q === 'thermal') {
      assert.ok(rows.some(row => row.content.startsWith('Thermal benchmark')));
      assert.ok(rows.every(row => row.id === actor.language.id ||
        (row.content.startsWith('Thermal benchmark') && row.project_id === (scope.project_id ?? null)
          && row.agent_id === (scope.agent_id ?? null))));
    } else {
      const expected = mode === 'semantic' ? [target] : [actor.language, target];
      assert.deepEqual(rows.map(key).sort(), expected.map(key).sort());
      assert.ok(response.items.some(x => x.item.id === target.id && x.reason === mode));
    }
    return response.tokens;
  });
  assert.equal(result.embeddings, semantic ? samples : 0);
  assert.equal(result.chat, 0);
}

async function conversations(lab, enabled, count) {
  const { actor, target } = lab.cases[0];
  if (actor.settings.enabled !== enabled)
    actor.settings = await lab.enable(actor.request, { enabled }, actor.settings.version);
  const ids = await chatMeasure(lab, enabled ? 'chat/on' : 'chat/off', 1, count, lab.cases[0],
    enabled ? [actor.language, target] : []);
  // Verify the actual persisted lineage after timing, including the warm-up.
  const { rows } = await lab.db.query(`SELECT target_id,item_id AS id,version,tokens FROM memory_uses
    WHERE user_id=$1 AND target_kind='conversation' AND target_id=ANY($2)`, [actor.user.id, ids]);
  const expected = enabled ? [actor.language, target].map(key).sort() : [];
  for (const id of ids) assert.deepEqual(rows.filter(r => r.target_id === id).map(key).sort(), expected);
  report('lineage', { size: lab.size, enabled, calls: ids.length, pins: rows.length,
    tokens_per_call: rows.reduce((n, r) => n + r.tokens, 0) / ids.length });
}

async function benchmark(cluster) {
  await using cleanup = new AsyncDisposableStack();
  if (compare) {
    const { baseline } = await import('./fixtures/memory-bench-baseline.mjs');
    return await baseline(cluster, cleanup, workload, samples, sourceDigest);
  }
  const source = sourceDigest();
  const { corpus, dimensions, populate } = await import('./fixtures/memory-bench-corpus.mjs');
  const lab = Object.assign(await corpus(cleanup, profile, workload), cluster);
  const perWindow = worker ? 512 : ({ soak: 60, ranking: 32 })[workload] ?? samples;
  await environment(lab, { profile, workload, samples: perWindow, max, dimensions, source,
    cases: lab.cases.length, users: lab.actors.length });
  await spaceUsed(lab, 'anchors');
  for (const size of workload === 'matrix' ? sizes.filter(n => n <= max) : [max]) {
    lab.size = size;
    report('population', { size, ...await populate(lab, size, lab.disk) });
    await spaceUsed(lab, 'populated');
    if (workload !== 'matrix') break;
    await quality(lab);
    for (const mode of ['fulltext', 'semantic', 'hybrid']) {
      await recall(lab, mode, 1);
      await recall(lab, mode, 8);
      await explain(lab, mode, mode === 'semantic' ? '冷却' : 'cooling');
    }
    await recall(lab, 'fulltext', 1, 'thermal');
    await explain(lab, 'fulltext', 'thermal');
    for (const enabled of sizes.indexOf(size) % 2 ? [true, false] : [false, true])
      await conversations(lab, enabled, samples);
    const first = lab.actors[0];
    if (!first.settings.enabled) first.settings = await lab.enable(first.request, {}, first.settings.version);
    await spaceUsed(lab, 'read');
  }
  if (workload === 'soak') await soak(lab, minutes);
  else if (workload === 'sources') await sources(lab, samples);
  else if (workload === 'ranking') await ranking(lab);
  else if (workload === 'prompts') await prompts(lab, samples);
  else if (workload === 'vectors') {
    for (const mode of ['semantic', 'hybrid']) {
      await recall(lab, mode, 1);
      await recall(lab, mode, 8);
      await explain(lab, mode, mode === 'semantic' ? '冷却' : 'cooling');
    }
  } else {
    if (tracing) report('trace_setup', await attachTrace(lab, cleanup));
    await workerLoad(lab, worker, tracing ? pending : undefined);
    if (workload === 'matrix') await invalidate(lab);
  }
  const source_unchanged = source === sourceDigest();
  assert.ok(source_unchanged);
  report('complete', { profile, workload, max, source_unchanged,
    chat: lab.model.state.chatCalls, embeddings: lab.model.state.embeddingCalls });
}

try { await disposable(benchmark, values['serial-plans'], worker); }
catch (error) {
  // Database errors, command arguments and assertions may include credentials
  // or request bodies. Show the location, never the raw exception or values.
  const stack = error.stack?.split('\n').filter(line => /at .*memory-bench|at .*benchmark-memory/u.test(line));
  const status = error.message?.match(/returned [0-9]{3} [a-zA-Z0-9_]+$/u)?.[0];
  console.error('Memory benchmark failed', error.name, error.code, status ?? '', stack?.join('\n'));
  process.exitCode = 1;
}
