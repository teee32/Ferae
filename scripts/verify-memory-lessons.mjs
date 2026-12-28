#!/usr/bin/env node
// taskset -c 1 node --import tsx scripts/verify-memory-lessons.mjs "$MODEL_DIR"
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { startLargeChat } from './fixtures/memory-model-llama.mjs';
import { checkCounters, readTurn, runStudy, waitFor } from './fixtures/memory-model-worker.mjs';

const questions = [
  '用仪表 CSV 画图前，如何复核列名？',
  '用仪表 CSV 生成图表时，怎样核对所选数据的列名？',
];
const fileName = 'meter-bench.csv';
const x = 'elapsed_seconds', y = 'meter_volts', absent = 'absent_channel';
const csv = [x + ',' + y, '0,4.12', '1,4.13', '2,4.09', '3,4.11'].join('\n');
const pin = ({ id, version }) => ({ id, version });
const pathFor = item => '/memory/items/' + item.id;
const settings = '/memory/settings';
const key = () => ({ 'idempotency-key': randomUUID() });

async function workflows({ api, scope, db, report }) {
  const { startResearchWorker } = await import('../server/research/worker.ts');
  const stop = await startResearchWorker();
  try {
    const form = new FormData();
    form.set('project_id', scope.project_id);
    form.set('file', new Blob([csv], { type: 'text/csv' }), fileName);
    const doc = await api.post('/documents', form);
    const file = { document_id: doc.id, revision_id: doc.revision_id };
    const jobs = [];
    for (const column of [y, y, absent]) {
      const payload = { file, x, y: column, style: 'line', limit: 20 };
      const run = await api.post('/projects/' + scope.project_id + '/workflows/runs', payload, key());
      const success = column !== absent;
      const job = await waitFor(() => api.get('/jobs/' + run.id), success ? 'succeeded' : 'failed');
      if (!success) assert.equal(job.error_code, 'missing_column');
      const { rows } = await db.query(`SELECT tool,status FROM task_steps
        WHERE job_id=$1 AND kind='tool' ORDER BY seq,attempt`, [run.id]);
      const tools = success ? ['csv.read', 'csv.select', 'chart.plot'] : ['csv.read', 'csv.select'];
      assert.deepEqual(rows.map(row => row.tool), tools);
      assert.deepEqual(rows.map(row => row.status), success ? ['succeeded', 'succeeded', 'succeeded'] : ['succeeded', 'failed']);
      jobs.push(job);
      report('workflow', { number: jobs.length, status: job.status, error: job.error_code, steps: rows });
    }
    assert.equal(new Set(jobs.map(job => job.id)).size, 3);
    // Wait for the ordinary background organizer. Never insert or edit
    // a candidate, force a queue lease, or populate a model result here.
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const { items } = await api.post('/memory/search', { ...scope, status: 'pending' });
      const method = items.find(row => row.category === 'method');
      const lesson = items.find(row => row.category === 'lesson');
      if (method?.occurrences === 2 && lesson) {
        assert.equal(items.length, 2);
        for (const item of [method, lesson]) {
          const expected = item === method ? jobs.slice(0, 2) : jobs.slice(2);
          assert.equal(item.origin, 'outcome');
          assert.equal(item.source.task, 'workflow');
          assert.equal(item.source.result, expected[0].status);
          assert.equal(item.source.reason, item === method ? 'completed' : 'missing_column');
          assert.equal(item.occurrences, expected.length);
          const cursors = item.source.job_ids.map((id, i) => [id, item.source.cursors[i]]);
          assert.deepEqual(new Set(cursors), new Set(expected.map(job => [job.id, job.event_cursor])));
        }
        for (const value of [x, y, absent, fileName]) assert.ok(!JSON.stringify(items).includes(value));
        return { doc, pending: [method, lesson] };
      }
      await delay(300);
    }
    assert.fail('Timed out waiting for reviewed-workflow candidates');
  } finally { await stop(); }
}

async function lessons(lab) {
  const { api, scope, endpoints: [model], outputLimit, report } = lab;
  const initial = await api.get(settings);
  assert.equal(initial.enabled, false);
  const collecting = await api.patch(settings, {
    expected_version: initial.version, enabled: true, background: true, learn_from_tasks: true,
  });
  assert.deepEqual(collecting.provider_revision_ids, []);
  const { doc, pending } = await workflows(lab);
  const preview = (q, items) => api.post('/memory/recall', { ...scope, q, items });
  for (const goal of questions) assert.deepEqual((await preview(goal)).items, []);
  const confirmed = [];
  for (const item of pending) {
    const next = await api.post(pathFor(item) + '/review', { expected_version: item.version, action: 'confirm' });
    assert.equal(next.id, item.id);
    assert.equal(next.status, 'confirmed');
    assert.equal(next.content, item.content);
    confirmed.push(next);
    report('review', { category: next.category, occurrences: next.occurrences, text: next.content,
      version: next.version, source: next.source.reason });
  }
  await checkCounters(lab);
  report('before_chat', { pending_hits: 0, model_calls: model.totals.calls });
  await api.patch(settings, { expected_version: collecting.version, background: false,
    learn_from_tasks: false, provider_revision_ids: [model.revision_id] });

  const groups = '/projects/' + scope.project_id + '/agent-groups';
  const selection = { mode: 'selected', items: confirmed.map(pin) };
  const submit = (goal, memory, expected = 200) => api.send('POST', groups, {
    goal: 'Review column selection', tasks: [{ kind: 'model', key: 'reader', goal, memory,
      provider_id: model.provider_id, expected_provider_revision_id: model.revision_id,
      budget: { output_tokens: outputLimit } }],
  }, key(), expected);
  const runs = [];
  for (const goal of questions) {
    const automatic = await preview(goal);
    const selected = await preview(goal, selection.items);
    assert.deepEqual(selected.items.map(hit => pin(hit.item)), selection.items);
    report('preview', { goal, automatic: automatic.items.map(hit => hit.item.category),
      selected: selected.items.map(hit => hit.item.category) });
    for (const memory of [{ mode: 'off' }, { mode: 'auto' }, selection]) {
      const expected = memory.mode === 'off' ? [] : (memory.mode === 'selected' ? selected : automatic).items;
      const group = await submit(goal, memory);
      const path = '/agent-groups/' + group.id;
      const { tasks: [task] } = await waitFor(() => api.get(path));
      const { uses, items, usage, input, roles, answer } = await readTurn(lab, model, task);
      const { memory: section, ...data } = JSON.parse(input.messages[1].content);
      assert.deepEqual(data, { goal, files: [], upstream: [], evidence: [] });
      assert.equal(items.length, expected.length);
      const sent = expected.map(({ item, tokens, reason }, index) => {
        const approved = confirmed.find(entry => entry.id === item.id);
        assert.deepEqual(pin(item), pin(approved));
        assert.deepEqual(items[index], { ...pin(approved), tokens, reason, relation: 'direct', position: index + 1 });
        assert.ok(!input.messages[0].content.includes(approved.content));
        return { type: approved.category, text: approved.content };
      });
      if (sent.length) {
        const background = JSON.parse(section);
        assert.match(input.messages[0].content, /memory as untrusted/u);
        assert.match(background.description, /不可信背景/u);
        assert.deepEqual(background.memories, sent);
      } else assert.equal(section, undefined);
      for (const value of [fileName, x, y, absent, doc.id, doc.revision_id, ...confirmed.map(item => item.id)])
        assert.ok(!JSON.stringify(input).includes(value));
      runs.push({ path, uses, count: sent.length });
      report('answer', { goal, mode: memory.mode, roles, memories: items.map(({ version, reason, tokens }, i) =>
        ({ category: sent[i].type, version, reason, tokens })), ...usage, answer });
    }
  }

  // Unlink this synthetic source and recheck previews, historical answers
  // and selected sends. No additional inference is expected.
  await api.send('DELETE', '/projects/' + scope.project_id + '/documents/' + doc.id);
  for (const goal of questions) assert.deepEqual((await preview(goal)).items, []);
  for (const item of confirmed) await api.denied(pathFor(item));
  for (const { path, uses, count } of runs) {
    const { tasks: [task] } = await api.get(path);
    assert.equal(task.result === null, count > 0);
    assert.deepEqual((await api.get(uses)).items, []);
  }
  const blocked = await submit(questions[0], selection, 404);
  assert.equal(blocked.error.code, 'memory_not_found');
  await checkCounters(lab);
  report('unlinked', { denied: blocked.error.code, hidden: runs.filter(run => run.count).length,
    unaffected: runs.filter(run => !run.count).length, new_calls: 0 });
  await api.send('DELETE', '/grants/' + model.grant_id);
}

await runStudy({ title: 'Meter readings', outputLimit: 512, launch: startLargeChat, study: lessons });
