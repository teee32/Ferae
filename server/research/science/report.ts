import { config } from '../../config.js';
import { HttpError } from '../../errors.js';
import type { Draft, Source } from './contracts.js';

const stances = { support: '支持', refute: '反驳', pending: '待核验' };
const fields = {
  data_sources: '数据来源', variables: '变量', controls: '基线或对照', steps: '实验步骤', metrics: '指标',
  criteria: '判定标准', risks: '风险', limitations: '限制', pending: '待验证项',
};

// Treat all author and source text as data. Only server-created links and
// citation numbers participate in the Markdown syntax.
function plain(text: string): string {
  return text.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;')
    .replace(/([\\`*_{}[\]()#+!|~])/gu, '\\$1').replace(/[\r\n]+/gu, '<br>');
}

function link(source: Source): string {
  const locator = { ...source.locator, source_block_id: source.source_block_id, source_revision_id: source.revision_id,
    revision_id: source.locator.revision_id ?? source.revision_id, quote: undefined };
  const hash = new URLSearchParams({ view: 'reader', id: source.document_id, locator: JSON.stringify(locator) });
  return `${config.clientOrigin}/#${hash}`;
}

export function markdown(draft: Draft, version: number): string {
  if (draft.evidence.some(row => !row.source)) {
    throw new HttpError(409, 'SCIENCE_SOURCE_CHANGED', '存在失效引用，请重新关联原文后再导出');
  }
  if (!draft.plan.confirmed || !draft.evidence.some(row => row.hypothesis_id === draft.selected_id && row.stance !== 'pending')
    || !draft.claims.length || draft.claims.some(claim => !claim.text.trim() || !claim.evidence_ids.length)) {
    throw new HttpError(409, 'INCOMPLETE_REPORT', '请确认实验计划，为选定假设提供证据，并为每条主张关联原文');
  }

  const parts = [`# ${plain(draft.question)}`, `研究记录 · 版本 ${version}`];
  const detail = (label: string, text: string) => { if (text.trim()) parts.push(`**${label}** ${plain(text)}`); };
  detail('范围', draft.scope);
  detail('目标', draft.goal);
  parts.push('## 假设比较');
  const hypotheses = new Map(draft.hypotheses.map((h, i) => [h.id, `H${i + 1}`]));
  for (const h of draft.hypotheses) {
    parts.push(`### ${hypotheses.get(h.id)}${h.id === draft.selected_id ? ' · 已选' : ''} ${plain(h.statement)}`);
    detail('支持理由', h.rationale);
    detail('反例', h.counterexample);
  }
  const comparison: string[] = [];
  for (const [id, label] of hypotheses) {
    const rows = draft.evidence.map((row, i) => ({ ...row, ref: `〔${i + 1}〕` })).filter(row => row.hypothesis_id === id);
    if (new Set(rows.map(row => row.source!.document_id)).size < 2) continue;
    const refs = (side: keyof typeof stances) => rows.filter(row => row.stance === side).map(row => row.ref).join('') || '—';
    comparison.push(`| ${label} | ${refs('support')} | ${refs('refute')} | ${refs('pending')} |`);
  }
  if (comparison.length) parts.push('## 文献立场对照', '按研究者标注整理。编号对应文末原文与版本。待核验条目仅供对照。',
    ['| 假设 | 支持 | 反驳 | 待核验 |', '| --- | --- | --- | --- |', ...comparison].join('\n'));
  parts.push('## 研究主张');
  for (const claim of draft.claims) {
    const refs = claim.evidence_ids.map(id => `〔${draft.evidence.findIndex(row => row.id === id) + 1}〕`).join('');
    parts.push(`**${claim.kind === 'fact' ? '文献事实' : '研究者推断'}** ${plain(claim.text)} ${refs}`);
  }
  parts.push('## 实验计划（已确认）');
  for (const key of Object.keys(fields) as (keyof typeof fields)[]) detail(fields[key], draft.plan[key]);
  parts.push('## 实验结果', draft.results.trim()
    ? `**用户手动录入，未经系统验证** ${plain(draft.results)}` : '待验证（尚未录入实验结果）');
  parts.push('## 文献证据');
  for (const [index, row] of draft.evidence.entries()) {
    const source = row.source!;
    parts.push(`### 〔${index + 1}〕${hypotheses.get(row.hypothesis_id)} · ${stances[row.stance]} · [${plain(source.title)}](${link(source)})`);
    parts.push(`> ${plain(source.quote)}`);
    detail('研究者备注', row.note);
    parts.push(`    文档 ${source.document_id}\n    修订 ${source.revision_id}\n    SourceBlock ${source.source_block_id}\n    原文哈希 ${source.content_hash}\n    索引指纹 ${source.source_fingerprint}`);
  }
  return parts.join('\n\n') + '\n';
}
