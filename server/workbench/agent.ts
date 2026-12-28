import type { z } from 'zod';

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
export interface ToolCall {
  id: string;
  name: string;
  arguments: unknown;
}
export type ToolMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; calls: ToolCall[] }
  | { role: 'tool'; id: string; name: string; content: string };
export interface Turn {
  text: string;
  calls: ToolCall[];
}

interface Agent<T> {
  signal: AbortSignal;
  messages: ToolMessage[];
  decide(messages: ToolMessage[]): Promise<Turn>;
  call(call: ToolCall): Promise<string>;
  pause?(): string | undefined;
  finish(text: string): Promise<T>;
}

/** The host owns authorization, turn reservations and durable checkpoints.
 * Never advance past a cancellation, including during a batch of calls. */
export async function drive<T>(agent: Agent<T>): Promise<T> {
  const { messages, signal } = agent;
  for (;;) {
    signal.throwIfAborted();
    const turn = await agent.decide(messages);
    signal.throwIfAborted();
    if (!turn.calls.length) return agent.finish(turn.text);
    messages.push({ role: 'assistant', content: turn.text, calls: turn.calls });
    for (const call of turn.calls) {
      signal.throwIfAborted();
      const content = await agent.call(call);
      messages.push({ role: 'tool', id: call.id, name: call.name, content });
      const pause = agent.pause?.();
      if (pause !== undefined) {
        signal.throwIfAborted();
        return agent.finish(pause);
      }
    }
  }
}

export interface Action<Context, Args, Result> {
  name: string;
  description: string;
  schema: z.ZodType<Args>;
  run(context: Context, args: Args): Promise<Result>;
}

export async function invoke<C, A, R>(
  action: Action<C, A, R>,
  context: C,
  raw: unknown,
  authorize: () => void | Promise<void>,
  beforeRun?: (args: A) => void | Promise<void>,
) {
  await authorize();
  const args = action.schema.parse(raw);
  if (beforeRun) {
    await beforeRun(args);
    await authorize();
  }
  const result = await action.run(context, args);
  await authorize();
  return result;
}
