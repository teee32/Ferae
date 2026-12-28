import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { newDraft, parse, updateSchema, validateDraft, type Draft } from '../../server/research/science/contracts.js';
import { markdown } from '../../server/research/science/report.js';

function fixture(): Draft {
  const selected = randomUUID();
  const id = randomUUID();
  const quote = 'Example <img src="https://example.invalid/image"> [text](https://example.invalid)\n# Heading';
  return {
    ...newDraft('研究问题'), selected_id: selected,
    hypotheses: [{ id: selected, statement: '待检验', rationale: '', counterexample: '' }],
    evidence: [{ id, hypothesis_id: selected, stance: 'refute', note: '![image](https://example.invalid)', source: {
      title: '文献](https://example.invalid)', document_id: randomUUID(), revision_id: randomUUID(), source_block_id: randomUUID(),
      content_hash: 'fixture', source_fingerprint: 'fixture', quote, locator: { type: 'markdown', start_line: 1, quote },
    } }],
    plan: { data_sources: '样本', variables: '条件', controls: '对照', steps: '记录', metrics: '指标', criteria: '标准',
      risks: '', limitations: '', pending: '', confirmed: true },
    claims: [{ kind: 'inference', text: '需要进一步检验', evidence_ids: [id] }],
  };
}

test('Markdown treats author and source content as text, with no quote in the reader URL', () => {
  const draft = fixture();
  validateDraft(draft);
  const report = markdown(draft, 3);
  assert.match(report, /研究者推断.*〔1〕/u);
  assert.match(report, /待验证（尚未录入实验结果）/u);
  assert.doesNotMatch(report, /<img|\]\(https:\/\/example\.invalid|\n# Heading/u);
  const hash = new URLSearchParams(report.match(/#(view=reader[^)]+)/u)![1]);
  const locator = JSON.parse(hash.get('locator')!);
  assert.equal(locator.quote, undefined);
  assert.equal(locator.source_block_id, draft.evidence[0]!.source!.source_block_id);
  assert.equal(locator.source_revision_id, draft.evidence[0]!.source!.revision_id);
});

test('incomplete plans, duplicated identifiers and made-up claim references fail validation', () => {
  const draft = fixture();
  const row = draft.evidence[0]!;
  assert.throws(() => validateDraft({ ...draft, plan: { ...draft.plan, variables: '' } }));
  assert.throws(() => validateDraft({ ...draft, evidence: [row, row] }));
  assert.throws(() => validateDraft({ ...draft, hypotheses: [...draft.hypotheses, ...draft.hypotheses] }));
  assert.throws(() => validateDraft({ ...draft, claims: [{ ...draft.claims[0]!, evidence_ids: [randomUUID()] }] }));
  assert.throws(() => parse(updateSchema, { draft: { ...draft, generated_results: 'unsupported' }, version: 1 }));
  for (const scope of ['invalid\0text', 'invalid\ud800']) {
    assert.throws(() => parse(updateSchema, { draft: { ...draft, scope }, version: 1 }));
  }
  assert.doesNotThrow(() => parse(updateSchema, { draft: { ...draft, scope: '实验 🧪' }, version: 1 }));
  assert.throws(() => markdown({ ...draft, claims: [] }, 1));
  assert.throws(() => markdown({ ...draft, evidence: [{ ...row, source: null }] }, 1));
});
