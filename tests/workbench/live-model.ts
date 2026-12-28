// Optional: real tool-capable Chat Completions endpoint, synthetic files only.
import { randomInt } from 'node:crypto';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { chatProvider } from '../../server/workbench/provider.js';
import { extensions } from '../../server/workbench/registry.js';
import { Engine } from '../../server/workbench/engine.js';
import { Store } from '../../server/workbench/store.js';
import { LocalEnvironment } from '../../server/workbench/environment.js';

const { WORKBENCH_MODEL_URL: url, WORKBENCH_MODEL: model, WORKBENCH_MODEL_KEY: key } = process.env;
if (!url || !model) throw Error('Set WORKBENCH_MODEL_URL and WORKBENCH_MODEL');
const provider = chatProvider(url, model, key);
const store = new Store(':memory:');
const engine = new Engine({ extensions, provider, host: new LocalEnvironment(), environments: ['local'] });
try {
  const space = store.open('test', store.create('test', 'demo').id);
  const file = {
    name: 'chapter.md',
    media: 'text/markdown',
    base: null,
    content: 'The train departs at platform 1.',
  };
  const before = engine.edit(space, file);
  const number = randomInt(1000, 10000);
  const saved = engine.edit(space, {
    ...file,
    base: before.id,
    content: 'The train departs at platform ' + number + '.',
  });
  const task = engine.submit(space, {
    session: space.session('edit').id,
    inputs: [saved.id],
    goal: 'Read chapter.md. What is the platform number? Answer with the number only.',
    tools: ['read_text', 'check_javascript'],
    template: 'agent',
    budget: { models: 4, calls: 3, seconds: 90 },
  });
  while (['running', 'queued'].includes(space.task(task.id).status)) await delay(100);
  const done = space.task(task.id);
  console.log({
    model,
    status: done.status,
    reason: done.reason,
    calls: done.models,
    tools: done.steps.map((s) => s.tool),
    edited: number,
    answer: done.answer,
  });
  assert.equal(done.status, 'succeeded');
  assert.equal(done.steps[0].tool, 'read_text');
  assert.deepEqual(done.steps[0].inputs, [saved.id]);
  assert.equal(done.answer?.trim(), String(number));
} finally {
  await engine.close();
  store.db.close();
}
