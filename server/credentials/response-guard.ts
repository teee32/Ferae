import { HttpError } from '../errors.js';
import type { ModelUsage } from './runtime.js';
import type OpenAI from 'openai';
import type Anthropic from '@anthropic-ai/sdk';

/** A paid response cannot be used or persisted. Carry only metering data
 * through the internal error path. Never copy any provider text into it. */
export class RejectedModelTurn extends HttpError {
  constructor(readonly inputTokens: number, readonly outputTokens: number,
    code: 'invalid_agent_output' | 'invalid_model_turn' | 'model_incomplete' = 'invalid_agent_output') {
    super(502, code, '模型返回的内容不能保存');
  }
}

/** A partial result may be valid Markdown, JSON, or a valid tool call.
 * Check the provider's terminal signal before anyone acts on its content.
 * A received refusal differs from a transport failure with an unknown cost. */
export function incompleteTurn({ input_tokens, output_tokens }: ModelUsage): never {
  if (input_tokens !== null && output_tokens !== null &&
    [input_tokens, output_tokens].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 2_147_483_647)) {
    throw new RejectedModelTurn(input_tokens, output_tokens, 'model_incomplete');
  }
  throw new HttpError(502, 'model_incomplete', '模型未完成本次输出');
}

// Some compatible servers omit the termination field entirely. Do not
// reinterpret an explicit interruption, refusal or null as a missing field.
export function requireChatCompletion(
  choice: OpenAI.Chat.Completions.ChatCompletion.Choice | undefined, usage: ModelUsage, tools: boolean,
) {
  if (!choice) return;
  const { message, finish_reason: reason } = choice;
  if (message?.refusal || message?.function_call || (!tools && message?.tool_calls?.length)) incompleteTurn(usage);
  if (reason === undefined || reason === 'stop') return;
  if (tools && reason === 'tool_calls' && message?.tool_calls?.length) return;
  incompleteTurn(usage);
}

export function requireResponseCompletion(response: OpenAI.Responses.Response, usage: ModelUsage) {
  if ((response.status !== undefined && response.status !== 'completed') || response.incomplete_details || response.error)
    incompleteTurn(usage);
  for (const item of response.output ?? []) {
    if ('status' in item && item.status !== undefined && item.status !== 'completed') incompleteTurn(usage);
    if (item.type === 'message' && item.content.some(part => part.type === 'refusal')) incompleteTurn(usage);
  }
}

export function meteredMessage(response: Anthropic.Message, tools: boolean): ModelUsage {
  const { stop_reason: reason, usage } = response;
  // Anthropic reports cache reads and creation separately from fresh input.
  const counts = [usage?.input_tokens, usage?.cache_creation_input_tokens ?? 0, usage?.cache_read_input_tokens ?? 0];
  const input = counts.every(n => Number.isSafeInteger(n) && n >= 0) ? counts.reduce((a, b) => a + b) : null;
  const measured = { input_tokens: input, output_tokens: usage?.output_tokens ?? null };
  if (!tools && response.content?.some(part => part.type === 'tool_use')) incompleteTurn(measured);
  if (reason === undefined || reason === 'end_turn' || reason === 'stop_sequence') return measured;
  if (tools && reason === 'tool_use' && response.content?.some(part => part.type === 'tool_use')) return measured;
  incompleteTurn(measured);
}

/** Match the actual key before returning model text to a caller or ledger.
 * Applications also parse fenced JSON, where a Unicode escape can conceal
 * a literal key until after the raw response has passed its first check. */
export function reflectsExecutionKey(text: string, key: string) {
  if (!key) return false;
  if (text.includes(key)) return true;
  if (!text.includes('\\')) return false;
  const body = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    // Canonical escaping handles keys which contain a quote or backslash.
    return JSON.stringify(JSON.parse(body)).includes(JSON.stringify(key).slice(1, -1));
  } catch (error) {
    // Non-JSON prose with backslashes stays plain text. Refuse excessive
    // nesting or another error while checking a parsed value.
    return !(error instanceof SyntaxError);
  }
}
