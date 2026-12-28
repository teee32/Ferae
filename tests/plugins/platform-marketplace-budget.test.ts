import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import type { Action, Block, Context } from '../../domain-sdk/platform/index.js';
import { readImport } from '../../server/platform/marketplace/entries.js';
import { normalizeImport } from '../../server/platform/marketplace/normalize.js';
import { budgetBundle } from './platform-marketplace-catalog.mjs';

test('offline budget package has no original HTML, server, tools or external permissions', async () => {
  const zip = await budgetBundle();
  const { model, files } = normalizeImport(await readImport(zip, 'budget.zip'));
  assert.equal(model.domain?.frontend, 'ui/main.js');
  assert.deepEqual(model.domain?.tools, []);
  assert.deepEqual(model.domain?.inputs, ['text/csv']);
  assert.deepEqual(model.domain?.outputs, ['text/csv']);
  assert.deepEqual(model.tool_servers, []);
  assert.equal(model.execution, undefined);
  assert.deepEqual([...files.keys()].sort(), ['NOTICE.txt','UPSTREAM-LICENSE.txt','plugin.json','ui/main.js']);
  assert.ok(files.get('ui/main.js')!.equals(await readFile('domain-sdk/examples/isolated-budget/ui/main.js')));
});

// Exercise only the checked-in Worker with an in-process SDK fixture.
// The opt-in upstream test never runs JavaScript from the npm package.
test('budget editor preserves cents, rejects inconsistent versions and offers a copy after a stale save', async t => {
  let blocks: Block[] = [];
  let invoke!: (value: Action) => Promise<void>;
  const context: Context = { protocol: 1, locale: 'en', theme: 'dark', width: 760, canWrite: true, tools: [],
    inputs: ['text/csv'], outputs: ['text/csv'] };
  const writes: { kind: string; base_id: string | null; text: string }[] = [];
  let csv = '';
  Object.defineProperty(globalThis, 'Ferae', { configurable: true, value: {
    ready: Promise.resolve(context),
    onAction(callback: typeof invoke) { invoke = callback; },
    render(next: Block[]) { blocks = next; },
    async pick() { return { id: 'existing' }; },
    async read() { return { version: { id: 'existing' }, text: csv }; },
    async save(value: typeof writes[number]) {
      writes.push(value);
      if (value.base_id === 'existing') throw Object.assign(new Error('stale'), { code: 'version_conflict' });
      return { id: 'saved' };
    },
  } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'Ferae'); });
  await import(pathToFileURL('domain-sdk/examples/isolated-budget/ui/main.js').href);
  const action = (id: string, changes: Record<string, string> = {}) => {
    const fields: Record<string, string> = {};
    for (const block of blocks) if (block.type === 'input') fields[block.id] = block.value;
    return invoke({ id, fields: { ...fields, ...changes } });
  };
  const status = () => {
    for (const block of blocks) if (block.type === 'status') return block.text;
    assert.fail('Missing editor status');
  };
  await action('save', { total: '0.01' });
  assert.equal(writes[0].text, 'Category,Amount,Percent\nMarketing,0.00,25.00\nEngineering,0.01,35.00\n' +
    'Operations,0.00,15.00\nSales,0.00,15.00\nR&D,0.00,10.00\n');
  await action('save', { marketing: '26' });
  assert.match(status(), /101.00%/);
  await action('save', { total: '1e9', marketing: '25' });
  assert.match(status(), /two decimals/);
  assert.equal(writes.length, 1);
  csv = writes[0].text.replace('Marketing,0.00', 'Marketing,0.03');
  await action('open');
  const confirm = () => blocks.some(b => b.type === 'button' && b.id === 'discard');
  assert.ok(confirm());
  await action('keep');
  const totalInput = () => blocks.some(b => b.type === 'input' && b.id === 'total' && b.value === '1e9');
  assert.ok(totalInput());
  await action('open');
  await action('discard');
  assert.match(status(), /Choose a CSV/);
  assert.ok(totalInput());
  csv = writes[0].text;
  await action('open');
  assert.ok(confirm());
  await action('discard');
  assert.equal(status(), 'Budget version existing');
  await action('save', { total: '99.99' });
  assert.match(status(), /baseline changed/);
  await action('copy');
  assert.equal(status(), 'Budget version saved');
  assert.deepEqual(writes.map(item => item.base_id), [null, 'existing', null]);
  assert.equal(writes[1].text, writes[2].text);
  const total = writes[2].text.trim().split('\n').slice(1).reduce((n, row) => n + Number(row.split(',')[1].replace('.', '')), 0);
  assert.equal(total, 9999);
});
