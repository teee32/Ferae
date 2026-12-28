import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { connectReading } from '../../domain-sdk/reading.js';
import type { AgentGroup } from '../../server/platform/orchestration/types.js';
import { fixture } from '../domain/database.js';
import { client, until } from './platform-client.js';

test('cold Reading worker shares four slots across ready CSV tasks and competing groups', {
  skip: process.env.VIBE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { app, owner } = await fixture(t);
  const { startAgentWorker } = await import('../../server/platform/orchestration/index.js');
  const { readingHost } = await import('../../server/platform/reading.js');
  const { request } = client(app, owner);
  const { id: project } = await request('POST', 'projects', { title: 'dispatch', visibility: 'private' }, 201);
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const sdk = connectReading({ api, project_id: project, headers: owner });
  const input = await sdk.save({ kind: 'csv' }, 'time,value\n1,4\n2,5\n3,9\n');
  const start = (count: number, calls = count): Promise<AgentGroup> => request('POST', 'projects/' + project + '/agent-groups', {
    goal: 'calculate', max_concurrency: 4, budget: { tool_calls: calls },
    tasks: Array.from({ length: count }, (_, i) => ({
      key: 'stats-' + i, kind: 'tool', tool: 'csv.stats', goal: 'mean', input_version_ids: [input.id],
    })),
  }, 202, { 'idempotency-key': randomUUID() });
  const intervals = new Map<string, { start: number; end: number }>();
  const run = async (...groups: AgentGroup[]) => {
    const host = readingHost([]);
    const stop = startAgentWorker({
      ...host,
      async execute(request) {
        const start = performance.now();
        const result = await host.execute(request);
        intervals.set(request.run_id, { start, end: performance.now() });
        return result;
      },
    }, { concurrency: 4 });
    try {
      return await Promise.all(groups.map(group => until<AgentGroup>(
        () => request('GET', 'agent-groups/' + group.id), current => current.status !== 'running')));
    } finally { await stop(); }
  };

  await t.test('four immediate tools are all in flight before the first publication', async () => {
    const [group] = await run(await start(4));
    assert.equal(group.status, 'succeeded');
    for (const item of group.tasks) assert.equal(JSON.parse(item.result!.text!).columns[1].mean, 6);
    const starts = group.tasks.map(item => Date.parse(item.started_at!));
    const ends = group.tasks.map(item => Date.parse(item.finished_at!));
    const overlap = Math.min(...ends) - Math.max(...starts);
    const runs = group.tasks.map(item => intervals.get(item.run_id)!);
    const executionOverlap = Math.min(...runs.map(r => r.end)) - Math.max(...runs.map(r => r.start));
    t.diagnostic('start spread ' + (Math.max(...starts) - Math.min(...starts)) + 'ms, overlap ' + overlap
      + 'ms, actual tool overlap ' + executionOverlap.toFixed(2) + 'ms');
    assert.ok(overlap > 0);
    assert.ok(executionOverlap > 0);
    assert.equal(new Set(group.tasks.map(item => item.result!.version_id)).size, 4);
    assert.equal(group.charged.tool_calls, 4);
  });

  await t.test('a busy group cannot take all slots when another group is ready', async () => {
    const [busy, short] = await run(await start(8), await start(1));
    assert.equal(busy.status, 'succeeded');
    assert.equal(short.status, 'succeeded');
    assert.ok(Date.parse(short.tasks[0].started_at!) < Math.min(...busy.tasks.map(task => Date.parse(task.finished_at!))));
  });

  await t.test('the same transaction cannot oversubscribe the final two calls', async () => {
    const [group] = await run(await start(4, 2));
    assert.equal(group.status, 'partial');
    assert.equal(group.charged.tool_calls, 2);
    assert.deepEqual(group.tasks.map(item => item.attempts), [1, 1, 0, 0]);
    for (const item of group.tasks.slice(2)) assert.equal(item.error_code, 'budget_exhausted');
  });
});
