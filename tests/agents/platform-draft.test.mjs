import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { draft, research, revisionText, toSpec, toolControls } from '../../sdk/client/src/protocol/platform/agents/draft.ts';

const file = { id: randomUUID(), kind: 'markdown', byte_size: 60 };
const binding = { tool: 'writing.revise', environment: 'local', version: '1', inputs: [], outputs: [], output_kind: '' };
const revision = raw => draft('a1', 'tool', { binding, edit: file.id, files: [file], ...revisionText(raw, file.id) });

test('the research preset sequences the chart without sharing statistics and requests report approval', () => {
  const tools = [
    { ...binding, tool: 'library.search' },
    { ...binding, tool: 'csv.stats', inputs: ['csv'], output_kind: 'json' },
    { ...binding, tool: 'plot_csv', inputs: ['csv'], output_kind: 'svg' },
    { ...binding, tool: 'research.report', output_kind: 'markdown' },
  ];
  const [search, stats, chart, report] = research({ tools });
  const csv = { ...file, kind: 'csv' };
  const figure = toSpec({ ...chart, files: [csv] });
  assert.deepEqual(figure.depends_on, [stats.key]);
  assert.deepEqual(figure.input_version_ids, [csv.id]);
  assert.equal(figure.share_from, undefined);
  const publish = toSpec(report);
  assert.equal(publish.approval, true);
  assert.deepEqual(publish.depends_on, [search.key, stats.key, chart.key]);
  assert.deepEqual(publish.share_from, publish.depends_on);
});

test('the full-text editor restores original UTF-8 and line boundaries before submission', () => {
  for (const prefix of ['', '\ufeff']) for (const sep of ['\r\n', '\n', '\r']) for (const end of ['', sep]) {
    const original = prefix + ['Article', 'Locked', 'Body'].join(sep) + end;
    const task = revision(original);
    assert.equal(task.context, 'Article\nLocked\nBody' + (end ? '\n' : ''));
    const body = toSpec({ ...task, context: task.context.replace('Body', 'Changed') }, 'Edit');
    assert.equal(body.context, original.replace('Body', 'Changed'));
    assert.equal(body.edit_version_id, file.id);
    assert.equal(body.approval, true);
    assert.ok(!Object.hasOwn(body, 'sourceFormat'));
  }
  assert.throws(() => revision('A\nB\r\nC'), /混用/);
  assert.throws(() => toSpec({ ...revision('A\r\nB'), edit: randomUUID() }, 'Edit'), /基线已变更/);
  assert.throws(() => toSpec({ ...revision('A\r\nB'), context: 'x\n'.repeat(8000) }, 'Edit'), /16384/);
});

test('plugin names never activate builtin document or replacement prompts', () => {
  for (const tool of ['library.search', 'writing.revise', 'revise']) {
    const program = { ...binding, tool, installation_id: randomUUID(), version: '1'.repeat(64), environment: 'bubblewrap',
      inputs: ['draft.md'], outputs: ['next.md'], output_kind: 'md' };
    assert.deepEqual(toolControls(program), { search: false, writing: false, canRevise: true });
    const task = draft('plugin', 'tool', { binding: program, goal: 'Review', files: [file] });
    const readonly = toSpec(task);
    assert.equal(readonly.edit_version_id, undefined);
    assert.equal(readonly.context, undefined);
    assert.equal(readonly.approval, true);
    const authorized = toSpec({ ...task, edit: file.id });
    assert.equal(authorized.installation_id, program.installation_id);
    assert.equal(authorized.edit_version_id, file.id);
    assert.throws(() => toSpec({ ...task, documents: [randomUUID()] }), /不能读取/);
    for (const change of [{ inputs: [] }, { outputs: ['a', 'b'] }, { output_kind: 'csv' }, { stdio: true }]) {
      assert.throws(() => toSpec({ ...task, binding: { ...program, ...change }, edit: file.id }), /修改提案/);
    }
  }
  assert.ok(toolControls(binding).writing);
  assert.ok(toolControls({ ...binding, tool: 'library.search' }).search);
});

test('a model draft transmits only block identities and the selected handoff version', () => {
  const blocks = [{ source_block_id: randomUUID(), revision_id: randomUUID(), document_id: randomUUID(), content_hash: 'a'.repeat(64) }];
  const handoff = { version: 4, fields: ['todos'] };
  const task = draft('focus', 'model', { provider: randomUUID(), providerRevision: randomUUID(), blocks, handoff, goal: 'Read the excerpt' });
  const input = toSpec(task);
  assert.equal(input.expected_provider_revision_id, task.providerRevision);
  assert.throws(() => toSpec({ ...task, providerRevision: '' }), /模型修订/);
  assert.deepEqual(input.handoff, handoff);
  assert.deepEqual(input.source_blocks, blocks);
  assert.equal(input.document_ids, undefined);
  assert.throws(() => toSpec({ ...task, documents: [blocks[0].document_id] }), /固定原文块/);
  assert.throws(() => toSpec({ ...task, modelTools: ['library.search'] }), /固定原文块/);
});

test('a model draft reserves one call per selected tool within both limits', () => {
  const task = draft('both', 'model', {
    provider: randomUUID(), providerRevision: randomUUID(), goal: 'Check measurements',
    files: [{ ...file, kind: 'csv' }], documents: [randomUUID()], modelTools: ['library.search', 'csv.stats'],
  });
  for (const budget of [{ model_calls: 1 }, { tool_calls: 1 }]) {
    assert.throws(() => toSpec({ ...task, budget }), /2 次模型调用和 2 次工具调用/);
    assert.throws(() => toSpec(task, '', budget), /2 次模型调用和 2 次工具调用/);
  }
  const budget = { model_calls: 2, tool_calls: 2 };
  assert.deepEqual(toSpec({ ...task, budget }, '', budget).model_tools, task.modelTools);
  const single = { ...task, modelTools: ['csv.stats'], documents: [], budget: { tool_calls: 1 } };
  assert.deepEqual(toSpec(single, '', single.budget).model_tools, single.modelTools);
});
