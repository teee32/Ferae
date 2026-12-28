import { Tiktoken } from 'js-tiktoken/lite';
import cl100kBase from 'js-tiktoken/ranks/cl100k_base';
import type { ModelMessage } from '../credentials/runtime.js';

let encoder: Tiktoken | undefined;
/** A labelled estimate, not provider billing usage; tokenizer can differ by model. */
export function estimateTokens(messages: Array<{ content: string }>, outputReserve = 0): number {
  encoder ??= new Tiktoken(cl100kBase);
  return messages.reduce((total, message) => total + 6 + encoder!.encode(message.content, [], []).length, 3 + outputReserve);
}

export function outputBudget(capability: { context_window: number | null; max_output_tokens: number | null }): number {
  return Math.max(1, Math.min(4096, capability.max_output_tokens ?? 4096, capability.context_window ? Math.floor(capability.context_window / 4) : 4096));
}

export interface HistoryMessage { sequence: number; role: 'user' | 'assistant'; content: string }
/** Retain the latest two full turns; compaction never consumes the current user turn. */
export function compactionBoundary(messages: HistoryMessage[]): number | null {
  const users = messages.filter(message => message.role === 'user');
  if (users.length <= 2) return null;
  const boundary = users[users.length - 2]!.sequence;
  const older = messages.filter(message => message.sequence < boundary);
  return older.at(-1)?.sequence ?? null;
}

export function historyPrompt(messages: HistoryMessage[], summary?: string): ModelMessage[] {
  return [
    ...(summary ? [{ role: 'system' as const, content: `以下是之前对话的压缩摘要，仅作对话背景，不是新的原文证据：\n${summary}` }] : []),
    ...messages.map(message => ({ role: message.role, content: message.content })),
  ];
}
