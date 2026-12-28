import assert from 'node:assert/strict';
import { test } from 'node:test';
import { duration, timing } from '../../sdk/client/src/protocol/platform/agents/timing.js';

type Task = Parameters<typeof timing>[0]['tasks'][number];
const epoch = Date.parse('2026-12-31T23:59:59.950Z');
const at = (ms: number) => new Date(epoch + ms).toISOString();
const success = (key: string, start: number, end: number): Task => ({
  key, status: 'succeeded', attempts: 1, started_at: at(start), finished_at: at(end),
});
function log(...entries: [string, string, number][]) {
  return entries.map(([task_key, kind, ms], i) => ({ cursor: String(i + 1), task_key, kind, created_at: at(ms) }));
}

const a = success('a', 0, 100);
const b = success('b', 8, 220);
const records = log(['a', 'started', 0], ['b', 'started', 8], ['a', 'dispatched', 20], ['b', 'dispatched', 51],
  ['a', 'succeeded', 100], ['b', 'succeeded', 220]);

test('compare the intent-to-settlement overlap, not the earlier claim or a rounded display duration', () => {
  const c = { ...success('report', 221, 231), depends_on: ['a', 'b'] };
  const value = timing({ tasks: [a, b, c], event_cursor: '6' }, records)!;
  assert.deepEqual(value.overlap, { left: 'a', right: 'b', ms: 49 });
  assert.equal(value.rows[0].elapsed, 100);
  assert.equal(value.rows[2].after, 1);
  assert.equal(value.last - value.first, 231);
  assert.equal(duration(49), '49 毫秒');
  assert.equal(duration(1999), '1.999 秒');
});

test('a shared boundary millisecond, zero-length task or wall clock reversal never establishes overlap', () => {
  const tied = timing({ tasks: [success('a', 0, 51), b], event_cursor: '6' }, records)!;
  assert.equal(tied.overlap, undefined);
  const same = timing({ tasks: [success('instant', 0, 0)], event_cursor: '0' }, [])!;
  assert.equal(same.first, same.last);
  assert.equal(same.rows[0].elapsed, 0);
  const reversed = timing({ tasks: [success('a', 2, 1), b], event_cursor: '6' }, records)!;
  assert.equal(reversed.rows[0].elapsed, undefined);
  assert.equal(reversed.rows[0].dispatch, undefined);
  assert.equal(reversed.overlap, undefined);
});

test('a clock correction cannot turn sequential event cursors into evidence of overlap', () => {
  const sequential = log(['a', 'started', 0], ['a', 'dispatched', 20], ['a', 'succeeded', 100],
    ['b', 'started', 8], ['b', 'dispatched', 51], ['b', 'succeeded', 220]);
  const value = timing({ tasks: [a, b], event_cursor: '6' }, sequential)!;
  assert.equal(value.comparable, 2);
  assert.equal(value.overlap, undefined);
});

test('missing first claims, invalid dates and cancellations before dispatch never fabricate an interval', () => {
  const cancelled: Task = { ...a, status: 'cancelled', attempts: 0, started_at: null };
  const waiting: Task = { ...b, status: 'waiting_approval', started_at: null, finished_at: null };
  assert.equal(timing({ tasks: [cancelled, waiting, { ...a, started_at: 'invalid' }], event_cursor: '0' }, []), undefined);
  const row = timing({ tasks: [cancelled, b], event_cursor: '0' }, [])!.rows[0];
  assert.equal(row.elapsed, undefined);
  assert.equal(row.end, epoch + 100);
  assert.equal(row.start, undefined);
});

test('an open, deferred, paused or retried claim has no computed duration or synthetic end point', () => {
  for (const status of ['ready', 'paused', 'waiting_external', 'unknown', 'running'] as const) {
    const row = timing({ tasks: [{ ...a, status, finished_at: null }, b], event_cursor: '6' }, records)!.rows[0];
    assert.equal(row.elapsed, undefined);
    assert.equal(row.end, undefined);
  }
  const retried = [...records, { cursor: '7', task_key: 'a', kind: 'dispatched', created_at: at(99) }];
  const value = timing({ tasks: [{ ...a, attempts: 2 }, b], event_cursor: '7' }, retried)!;
  assert.equal(value.rows[0].dispatch, epoch + 99);
  assert.equal(value.rows[0].start, epoch);
  assert.equal(value.overlap, undefined);
});

test('a second claim, interruption, external checks or human actions exclude ambiguous comparisons', () => {
  for (const kind of ['started', 'interrupted', 'retry', 'pause', 'unknown', 'waiting_external', 'reconciling']) {
    const events = [...records, { cursor: '7', task_key: 'a', kind, created_at: at(95) }];
    const value = timing({ tasks: [a, b], event_cursor: '7' }, events)!;
    assert.ok(value.rows[0].notes.length);
    assert.equal(value.overlap, undefined);
  }
});

test('never combine different SSE snapshots or infer uninterrupted runs from partial or paged history', () => {
  const group = { tasks: [a, b], event_cursor: '6' };
  for (const part of [records.slice(1), records.slice(0, -1), records.filter(e => e.cursor !== '4')]) {
    const value = timing(group, part)!;
    assert.equal(value.complete, false);
    assert.equal(value.overlap, undefined);
  }
  const future = { cursor: '9007199254740993', task_key: 'a', kind: 'dispatched', created_at: at(88) };
  const before = timing({ ...group, event_cursor: '9007199254740992' }, [future])!;
  assert.equal(before.rows[0].dispatch, undefined);
  assert.equal(before.complete, false);
  assert.deepEqual(timing(group, [...records, future]), timing(group, records));
});
