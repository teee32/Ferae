// Deterministic test responses for the reading workflows. Never imported by production.
export function readingModelOutput(prompt, ids) {
  const quoteLine = /^选区原文：(.*)$/mu.exec(prompt)?.[1];
  const quote = quoteLine ? JSON.parse(quoteLine) : '';
  if (prompt.includes('"steps"')) return { steps: [{ reason: '这段原文有助于理解研究问题。', source_block_ids: ids.slice(0, 1) }] };
  if (prompt.includes('"part_of_speech"')) return { term: quote, part_of_speech: '名词或短语', definition: '结合原句理解的测试释义。', translation: '这是原句的测试译文。', source_block_ids: ids.slice(0, 1) };
  if (prompt.includes('"spans"')) return { translation: '这是选句的测试译文。', explanation: '句子主干表达原文的主要关系。', spans: [{ start: 0, end: quote.length, text: quote, role: 'main', label: '主干', explanation: '保留原句的字面表达。' }], source_block_ids: ids.slice(0, 1) };
  if (prompt.includes('"meaning"')) return { meaning: { text: '原文段落讨论了当前研究主题。', source_block_ids: ids.slice(0, 1) }, terms: [], reasoning: [], uncertainty: '更广泛的结论需要更多上下文。' };
  if (prompt.includes('"claims"')) return { claims: [{ text: '当前片段讨论研究主题。', source_block_ids: ids.slice(0, 1) }], evidence: [{ text: '该观点可在原文片段核对。', source_block_ids: ids.slice(0, 1) }], limitations: [], open_questions: ['其他条件下是否同样适用？'] };
  return undefined;
}
