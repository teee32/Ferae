import { z } from 'zod';

const refs = z.array(z.string().uuid()).min(1).max(32);
const text = z.string().min(1).max(8000);
const claim = z.object({ text, source_block_ids: refs });
export const readingActionKinds = ['dictionary', 'sentence_analysis', 'passage_explanation', 'reading_brief'] as const;
export type ReadingActionKind = typeof readingActionKinds[number];
export function isReadingAction(kind: string): kind is ReadingActionKind {
  return (readingActionKinds as readonly string[]).includes(kind);
}

/** Versioned, code-owned actions. Source text is supplied by the application, never generated. */
export const readingActions = {
  dictionary: {
    version: 1,
    limit: 300,
    schema: z.object({ term: z.string().min(1).max(300), part_of_speech: z.string().max(200), phonetic: z.string().max(200).optional(), definition: text, translation: text, source_block_ids: refs }),
    instruction: '结合原句解释选中的词或短语（含专业术语）。可使用通用语言知识，但不得将推测说成作者定义；不确定的音标留空。返回 {"term":"词或原形","part_of_speech":"词性","phonetic":"可省略","definition":"当前语境释义","translation":"选区所在句子的译文","source_block_ids":["原文ID"]}。',
  },
  sentence_analysis: {
    version: 1,
    limit: 2000,
    schema: z.object({ translation: text, explanation: text, spans: z.array(z.object({ start: z.number().int().nonnegative(), end: z.number().int().positive(), text: z.string().min(1), role: z.enum(['main', 'clause', 'modifier']), label: z.string().min(1).max(200), explanation: z.string().max(2000) })).min(1).max(40), source_block_ids: refs }),
    instruction: '拆解选中句子的主干、从句、修饰关系与难点。返回 {"translation":"译文","explanation":"整体难点","spans":[{"start":0,"end":5,"text":"完全对应选区的文字","role":"main 或 clause 或 modifier","label":"成分","explanation":"解释"}],"source_block_ids":["原文ID"]}。start/end 是选区原文中 UTF-16 起止下标（end 不含），每项 text 必须与该范围逐字一致。至少标一处主干；不得改写原句。',
  },
  passage_explanation: {
    version: 1,
    limit: 8000,
    schema: z.object({ meaning: claim, terms: z.array(claim).max(12), reasoning: z.array(claim).max(12), uncertainty: z.string().max(4000) }),
    instruction: '解释所选段落的核心意思、术语和论证关系，区分作者陈述与自己的推断。返回 {"meaning":{"text":"核心意思","source_block_ids":["ID"]},"terms":[{"text":"术语及解释","source_block_ids":["ID"]}],"reasoning":[{"text":"论证关系","source_block_ids":["ID"]}],"uncertainty":"当前上下文不足以确定什么"}。',
  },
  reading_brief: {
    version: 1,
    limit: 12000,
    schema: z.object({ claims: z.array(claim).min(1).max(6), evidence: z.array(claim).min(1).max(8), limitations: z.array(claim).max(6), open_questions: z.array(z.string().min(1).max(1000)).max(6) }),
    instruction: '仅就提供的片段制作阅读简报。返回 {"claims":[{"text":"观点","source_block_ids":["ID"]}],"evidence":[{"text":"证据","source_block_ids":["ID"]}],"limitations":[{"text":"原文明确的适用条件或局限","source_block_ids":["ID"]}],"open_questions":["当前片段未能回答的问题"]}。不推断整本书没有讨论什么，不要求固定数量。',
  },
} as const;
