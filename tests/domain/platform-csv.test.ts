import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import type { Action, Block, Target } from '../../domain-sdk/platform/index.js';

const source = await readFile('domain-sdk/examples/isolated-csv/ui/main.js', 'utf8');
const normalized = 'day,count\nA,8\nB,27\n';

// Inspect only the checked-in example's protocol calls. Ferae, browser
// isolation and the real plot tool are exercised by platform-frontend.e2e.ts.
async function editor(raw: string) {
  let action!: (event: Action) => Promise<void>;
  let blocks: Block[] = [];
  let selected = '';
  const picks: string[] = [];
  const saves: (Target & { text: string })[] = [];
  const inputs: string[][] = [];
  const Ferae = {
    ready: Promise.resolve({ canWrite: true, locale: 'zh-CN', tools: [{ tool: 'plot_csv', version: '1', environment: 'local' }] }),
    render: (view: Block[]) => { blocks = structuredClone(view); },
    onAction: (handler: typeof action) => { action = handler; },
    pick: async () => {
      picks.push(selected);
      if (!selected) throw new Error('user_denied');
      return { id: selected };
    },
    read: async (id: string) => {
      if (id === 'unreadable') throw new Error('version_denied');
      return { version: { id }, text: raw };
    },
    save: async (value: Target & { text: string }) => {
      saves.push(structuredClone(value));
      return { id: 'saved' };
    },
    run: async (value: Target) => {
      inputs.push(structuredClone(value.input_version_ids!));
      throw new Error('user_denied');
    },
  };
  await runInNewContext(source, { Ferae });
  function text() {
    for (const block of blocks) if (block.type === 'textarea') return block.value;
    assert.fail('Missing CSV field');
  }
  const click = async (id: string, chosen = '', data = text()) => {
    selected = chosen;
    assert.ok(blocks.some(b => b.type === 'button' && b.id === id && !b.disabled));
    await action({ id, fields: { data, env: '0' } });
  };
  await click('open', 'original');
  return { click, text, picks, saves, inputs };
}

test('a CRLF or CR source uses its selected version without a save or discard prompt when not edited', async () => {
  for (const ending of ['\r\n', '\r']) {
    const ui = await editor(normalized.replaceAll('\n', ending));
    assert.equal(ui.text(), normalized);
    await ui.click('plot');
    assert.deepEqual(ui.inputs, [['original']]);
    assert.deepEqual(ui.saves, []);
    await ui.click('open', 'replacement');
    assert.deepEqual(ui.picks, ['original', 'replacement']);
  }
});

test('a pending CSV is replaced only after explicit discard, selection and a successful read', async () => {
  const ui = await editor(normalized);
  const draft = 'x,value\nX,2\n';
  await ui.click('open', 'replacement', draft);
  await ui.click('keep');
  assert.equal(ui.text(), draft);
  assert.deepEqual(ui.picks, ['original']);
  for (const selected of ['', 'unreadable']) {
    await ui.click('open');
    await ui.click('discard', selected);
    assert.equal(ui.text(), draft);
  }
  assert.deepEqual(ui.saves, []);
  await ui.click('save');
  assert.deepEqual(ui.saves, [{ kind: 'csv', base_id: 'original', text: draft }]);
  await ui.click('open', 'another');
  await ui.click('open', '', draft);
  await ui.click('discard', 'replacement');
  assert.equal(ui.text(), normalized);
  await ui.click('plot');
  assert.deepEqual(ui.inputs, [['replacement']]);
  assert.equal(ui.saves.length, 1);
});
