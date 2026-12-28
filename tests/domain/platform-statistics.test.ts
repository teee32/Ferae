// Unit test of the repository's own example. The fixture only records SDK
// calls, the Chromium suite verifies layout, the actual bridge and Python.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import type { Action, Binding, Block, Target } from '../../domain-sdk/platform/index.js';

const source = await readFile('domain-sdk/examples/isolated-statistics/ui/main.js', 'utf8');
const version = 'd'.repeat(64);
const binding = (environment: string): Binding => ({ tool: 'csv_summary', environment, version });

async function example(tools: Binding[], locale: string) {
  let blocks: Block[] = [];
  let click!: (event: Action) => Promise<void>;
  const runs: (Binding & Target)[] = [];
  const Ferae = {
    ready: Promise.resolve({ tools, locale, width: 320, canWrite: true }),
    render: (view: Block[]) => { blocks = structuredClone(view); },
    onAction: (handler: typeof click) => { click = handler; },
    save: async () => ({ id: 'fixed-csv' }),
    run: async (request: Binding & Target) => {
      runs.push(structuredClone(request));
      return { id: 'test-run' };
    },
    async *subscribe() {
      yield { stage: 'failed', status: 'failed', error_code: 'plugin_nonzero_exit' };
    },
  };
  await runInNewContext(source, { Ferae });
  return { view: () => blocks, runs, click };
}

test('CSV workspace keeps similar remote IDs distinct and submits the exact authorized binding', async () => {
  const first = '2d743a1e-df45-4ed0-8eee-6cbddc36d214';
  const second = '2d743a1e-42bd-47d0-8eee-6cbddc36d214';
  const ui = await example([binding('bubblewrap'), binding(first), binding(second)], 'en-US');
  const select = ui.view().find(block => block.type === 'select');
  assert.ok(select);
  assert.equal(select.options[0].label, 'bubblewrap');
  assert.notEqual(select.options[1].label, select.options[2].label);
  const details = ui.view().flatMap(block => block.type === 'text' ? block.text : []).join('\n');
  assert.ok(details.includes('#2 · ' + first) && details.includes('#3 · ' + second));
  assert.ok(details.includes('csv_summary · SHA-256 ' + version));
  await ui.click({ id: 'run', fields: { env: select.options[2].value, data: 'sensor,value\nA,NaN' } });
  assert.deepEqual(ui.runs, [{ ...binding(second), base_id: null, kind: 'markdown', input_version_ids: ['fixed-csv'] }]);
  const status = ui.view().find(block => block.type === 'status');
  assert.ok(status && 'text' in status);
  assert.match(status.text, /Replace NaN.*plugin_nonzero_exit/);
});

test('CSV workspace hides execution controls without a matching program grant', async () => {
  const ui = await example([{ ...binding('bubblewrap'), tool: 'other' }], 'zh-CN');
  assert.ok(!ui.view().some(block => block.type === 'select' || (block.type === 'button' && block.id === 'run')));
  assert.ok(ui.view().some(block => block.type === 'text' && block.text.includes('请核对前端、程序与环境授权')));
  assert.deepEqual(ui.runs, []);
});
