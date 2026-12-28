import type { operations } from '../../generated-api.js';
import type { Claim, Draft, Evidence, Source } from './types.js';

type Proposal = operations['post_projects__projectId_knowledge']['requestBody']['content']['application/json'];
type Cited = Evidence & { source: Source };

/** Display an exact, bounded piece of the authorized source. A Markdown
 * quotation is preferred over a title. Never store the excerpt as evidence. */
export function excerpt(quote: string, focus: string, format?: unknown) {
  let term = focus.trim();
  const marker = /^>[ \t]+/m.exec(quote);
  const preferred = marker ? marker.index + marker[0].length : 0;
  const hit = term ? quote.indexOf(term, preferred) : preferred;
  let at = hit < 0 ? quote.indexOf(term) : hit;
  // PDF.js can split a decimal into three text items. Match only horizontal
  // space around the point, never join columns, digits or lines. Highlight the
  // actual characters instead of substituting the user's search term.
  if (at < 0 && format === 'pdf' && /^\d+\.\d+$/u.test(term)) {
    for (const match of quote.matchAll(/(?<!\d)\d+[\t\p{Zs}]*\.[\t\p{Zs}]*\d+/gu)) {
      if (match[0].replace(/\s/gu, '') === term) {
        at = match.index;
        term = match[0];
        break;
      }
    }
  }
  if (at < 0) return null;
  const line = quote.lastIndexOf('\n', at - 1) + 1;
  const start = Math.max(at >= preferred ? preferred : 0, line, at - 80);
  const before = quote.slice(start, at).replace(/^[\uDC00-\uDFFF]/u, '');
  const remaining = quote.slice(at + term.length);
  const after = Array.from(remaining.slice(0, 360)).slice(0, 180 - Array.from(before).length).join('');
  return { before: (start > line && start !== preferred ? '…' : '') + before,
    term, after: after + (remaining.length > after.length ? '…' : '') };
}

/** A conflict flag reflects the researcher's stances on one hypothesis.
 * Opposite labels alone never resolve the scientific question. */
export function comparisons(draft: Draft) {
  return draft.hypotheses.flatMap((hypothesis, index) => {
    const rows = draft.evidence.filter((row): row is Cited =>
      row.hypothesis_id === hypothesis.id && !!row.source);
    const count = new Set(rows.map(row => row.source.document_id)).size;
    if (count < 2) return [];
    const support = rows.filter(row => row.stance === 'support');
    const refute = rows.filter(row => row.stance === 'refute');
    const pending = rows.filter(row => row.stance === 'pending');
    const conflict = support.some(a => refute.some(b => a.source.document_id !== b.source.document_id));
    return [{ hypothesis, index, count, conflict, support, refute, pending }];
  });
}

export function comparisonClaim(rows: Evidence[]): Claim {
  return {
    kind: 'inference', text: '',
    evidence_ids: rows.filter(row => row.source && row.stance !== 'pending').map(row => row.id),
  };
}

/** Whitelist exactly what the user is proposing to share. Internal study
 * IDs, hypotheses, experiment notes and source text do not cross this boundary. */
export function proposalFor(draft: Draft, claim: Claim, title: string, resolved: boolean): Proposal {
  const rows = claim.evidence_ids.map(id => draft.evidence.find(row => row.id === id));
  if (!title.trim() || title.trim().length > 240 || !claim.text.trim() || !rows.length) {
    throw new Error('请先填写标题、主张和引用');
  }
  const sources = new Map<string, Source>();
  for (const row of rows) {
    if (!row?.source || row.stance === 'pending') throw new Error('引用不可用，请核验原文');
    sources.set(row.source.source_block_id, row.source);
  }
  if (sources.size > 16) throw new Error('每条项目知识最多绑定 16 段原文，请拆分主张');
  const disputed = comparisons(draft).some(group => group.conflict &&
    group.support.some(a => rows.includes(a) && group.refute.some(b =>
      rows.includes(b) && a.source.document_id !== b.source.document_id)));
  return {
    title: title.trim(), scope: 'research',
    content: (claim.kind === 'inference' ? '研究者推断 · ' : '文献记载 · ') + claim.text.trim(),
    conflict: disputed && !resolved ? '对同一假设存在相反立场，待核对方法及适用范围' : '',
    sources: [...sources.values()].map(({ document_id, revision_id, source_block_id, content_hash, source_fingerprint }) =>
      ({ kind: 'block', document_id, revision_id, source_block_id, content_hash, source_fingerprint })),
  };
}
