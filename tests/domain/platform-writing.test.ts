// Only the repository's own example is loaded here. These fixtures record
// protocol calls, not browser isolation, permissions or persistence.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import type { Action, Block, Target } from '../../domain-sdk/platform/index.js';

const source = await readFile('domain-sdk/examples/isolated-writing/ui/main.js', 'utf8');
const file = (kind: string) => ({ id: randomUUID(), artifact_id: randomUUID(), kind });
type File = ReturnType<typeof file>;
const report = file('markdown');
const chart = file('svg');
const corrected = { ...chart, id: randomUUID() };
const marker = (svg: File) => 'SVG · ' + svg.artifact_id + ' · ' + svg.id;
const cite = (body: string, svg: File) => body + '\n\n' + marker(svg) + '\n';

async function editor(raw: string, tracking = true) {
  let view: Block[] = [];
  let action!: (event: Action) => Promise<void>;
  let selection: File | undefined;
  let current: Action;
  let expired = false;
  const edits: string[] = [];
  const permitted = new Map<string, File>();
  const reads: string[] = [];
  const saves: (Target & { text: string })[] = [];
  let head = report;
  const Ferae = {
    ready: Promise.resolve({ canWrite: true, locale: 'zh-CN' }),
    render: (blocks: Block[]) => { view = structuredClone(blocks); },
    onAction: (handler: typeof action) => { action = handler; },
    markDraftChanged: tracking ? async (event: Action) => {
      assert.equal(event, current);
      if (expired) throw Object.assign(new Error('gesture_required'), { code: 'gesture_required' });
      edits.push(event.id);
    } : undefined,
    pick: async (kinds: string[]) => {
      if (!selection) throw new Error('user_denied');
      assert.deepEqual([...kinds], [selection.kind]);
      permitted.set(selection.id, selection);
      return selection;
    },
    read: async (id: string) => {
      reads.push(id);
      const version = permitted.get(id);
      assert.ok(version);
      return { version, text: id === report.id ? raw : '<svg/>' };
    },
    save: async (input: Target & { text: string }) => {
      saves.push(structuredClone(input));
      head = { ...report, id: randomUUID() };
      return head;
    },
  };
  await runInNewContext(source, { Ferae, TextEncoder });
  function body() {
    for (const block of view) if (block.type === 'textarea') return block.value;
    throw new Error('No editor');
  }
  function button(id: string) {
    for (const block of view) if (block.type === 'button' && block.id === id) return block;
    return undefined;
  }
  async function click(id: string, chosen?: File, text = body()) {
    selection = chosen;
    current = { id, fields: { body: text } };
    await action(current);
  }
  await click('open', report);
  const status = () => view.find(block => block.type === 'status');
  return { body, button, click, reads, saves, edits, status, expire: () => { expired = true; }, head: () => head.id };
}

test('opening a report requires explicit confirmation of the exact artifact and SVG version', async () => {
  const ui = await editor(cite('First report\n', chart).replaceAll('\n', '\r\n'));
  assert.equal(ui.body(), 'First report\n');
  assert.deepEqual(ui.reads, [report.id]);
  assert.ok(ui.button('confirm'));
  assert.ok(ui.button('save')?.disabled);
  await ui.click('save', undefined, 'Revised');
  await ui.click('confirm'); // dismissed picker
  await ui.click('confirm', corrected);
  await ui.click('confirm', { ...chart, artifact_id: randomUUID() });
  await ui.click('save');
  assert.equal(ui.body(), 'Revised');
  assert.deepEqual(ui.reads, [report.id]);
  assert.deepEqual(ui.saves, []);
  await ui.click('confirm', chart);
  await ui.click('save');
  const parent = ui.head();
  await ui.click('save', undefined, 'Revised again');
  assert.deepEqual(ui.reads, [report.id, chart.id]);
  assert.deepEqual(ui.saves, [
    { kind: 'markdown', base_id: report.id, text: cite('Revised', chart), input_version_ids: [chart.id] },
    { kind: 'markdown', base_id: parent, text: cite('Revised again', chart), input_version_ids: [chart.id] },
  ]);
});

test('replacing or removing a chart changes body and provenance together', async () => {
  const ui = await editor(cite('Report', chart));
  await ui.click('replace', corrected);
  await ui.click('save');
  const parent = ui.head();
  await ui.click('remove');
  await ui.click('save');
  assert.deepEqual(ui.reads, [report.id, corrected.id]);
  assert.deepEqual(ui.saves, [
    { kind: 'markdown', base_id: report.id, text: cite('Report', corrected), input_version_ids: [corrected.id] },
    { kind: 'markdown', base_id: parent, text: 'Report', input_version_ids: [] },
  ]);
});

test('legacy duplicate pins cannot be silently collapsed or restored by pasting reserved markers', async () => {
  const ui = await editor(cite(cite('Report', chart), corrected));
  assert.equal(ui.button('confirm'), undefined);
  assert.ok(ui.button('save')?.disabled);
  await ui.click('save');
  await ui.click('remove');
  await ui.click('save', undefined, 'Pasted ' + marker(chart));
  await ui.click('save', undefined, 'SVG · malformed');
  assert.deepEqual(ui.saves, []);
  assert.deepEqual(ui.reads, [report.id]);
  await ui.click('save', undefined, 'Clean report');
  assert.deepEqual(ui.saves, [{ kind: 'markdown', base_id: report.id, text: 'Clean report', input_version_ids: [] }]);
});

test('an appended citation cannot exceed the approved text limit', async () => {
  const ui = await editor('Report');
  await ui.click('pin', chart);
  await ui.click('save', undefined, 'x'.repeat(512 * 1024));
  assert.deepEqual(ui.saves, []);
  assert.equal(ui.body().length, 512 * 1024);
});

test('a citation-only replacement or removal cannot disappear on open, cancellation or failed selection', async () => {
  const ui = await editor(cite('Body', chart));
  await ui.click('replace', corrected);
  await ui.click('open', report);
  assert.ok(ui.button('keep'));
  assert.ok(ui.button('discard'));
  assert.deepEqual(ui.reads, [report.id, corrected.id]);
  await ui.click('keep');
  await ui.click('open');
  await ui.click('discard'); // version picker dismissed
  await ui.click('save');
  assert.deepEqual(ui.saves[0], {
    kind: 'markdown', base_id: report.id, text: cite('Body', corrected), input_version_ids: [corrected.id],
  });
  await ui.click('remove');
  await ui.click('open', report);
  assert.ok(ui.button('keep'));
  await ui.click('keep');
  assert.ok(ui.button('pin'));
  await ui.click('open');
  await ui.click('discard', report);
  assert.ok(ui.button('confirm'));
  assert.deepEqual(ui.reads, [report.id, corrected.id, report.id]);
  assert.equal(ui.saves.length, 1);
});

test('first pin is a draft, confirming the original chart is not, and published edits become the new baseline', async () => {
  const draft = await editor('Body');
  await draft.click('pin', chart);
  await draft.click('open', report);
  assert.ok(draft.button('discard'));
  await draft.click('keep');
  await draft.click('save');
  await draft.click('open', report);
  assert.deepEqual(draft.reads, [report.id, chart.id, report.id]);

  const ui = await editor(cite('Body', chart).replaceAll('\n', '\r\n'));
  await ui.click('confirm', chart);
  await ui.click('open', report);
  assert.equal(ui.button('discard'), undefined);
  await ui.click('open', report, 'Unpublished');
  assert.ok(ui.button('keep'));
  await ui.click('keep');
  assert.equal(ui.body(), 'Unpublished');
  assert.deepEqual(ui.reads, [report.id, chart.id, report.id]);
});

test('the original gesture is marked once per actual citation change, never for cancellation or read-only confirmation', async () => {
  const ui = await editor(cite('Pinned', chart));
  await ui.click('confirm');
  await ui.click('confirm', corrected);
  await ui.click('confirm', chart);
  await ui.click('replace', chart);
  await ui.click('replace');
  assert.deepEqual(ui.edits, []);
  await ui.click('replace', corrected);
  await ui.click('remove');
  await ui.click('pin', chart);
  assert.deepEqual(ui.edits, ['replace', 'remove', 'pin']);
  assert.deepEqual(ui.saves, []);
});

test('a gesture expiring while replacing or removing a citation retains the earlier reference and draft', async () => {
  const ui = await editor(cite('Pinned', chart));
  await ui.click('confirm', chart);
  ui.expire();
  await ui.click('replace', corrected, 'Draft');
  assert.match(JSON.stringify(ui.status()), /操作已过期/);
  await ui.click('remove');
  assert.match(JSON.stringify(ui.status()), /操作已过期/);
  assert.deepEqual(ui.edits, []);
  await ui.click('save');
  assert.deepEqual(ui.saves, [
    { kind: 'markdown', base_id: report.id, text: cite('Draft', chart), input_version_ids: [chart.id] },
  ]);
});

test('a legacy host can open a report and reconfirm its existing chart without promising draft tracking', async () => {
  const ui = await editor(cite('Pinned', chart), false);
  await ui.click('confirm', chart);
  assert.equal(ui.button('replace'), undefined);
  assert.equal(ui.button('remove'), undefined);
  await ui.click('save', undefined, 'Edited');
  assert.deepEqual(ui.saves[0].input_version_ids, [chart.id]);
});
