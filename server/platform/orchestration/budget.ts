import { HttpError } from '../../errors.js';
import type { AgentBudget, TaskSpec } from './types.js';

const fields = ['model_calls', 'tool_calls', 'input_tokens', 'output_tokens', 'wall_seconds'] as const;
export const zero: AgentBudget = { model_calls: 0, tool_calls: 0, input_tokens: 0, output_tokens: 0, wall_seconds: 0 };
export const groupDefaults: AgentBudget = {
  model_calls: 32, tool_calls: 64, input_tokens: 524288, output_tokens: 65536, wall_seconds: 7200,
};

const usesModel = (spec: TaskSpec) => !!spec.provider_id || spec.kind === 'model' || spec.kind === 'plan';
const usesTool = (spec: TaskSpec) => !!(spec.model_tools || spec.skill) || spec.kind === 'tool' ||
  (spec.kind === 'summary' && !usesModel(spec));

/** The parent intent owns elapsed time. Inner ledger entries own only the
 * calls delegated to them, so a skill load is never counted twice. */
export function intentMeter(spec: TaskSpec, meter: AgentBudget): Partial<AgentBudget> {
  if (spec.model_tools) return { wall_seconds: meter.wall_seconds };
  if (spec.skill) {
    const { model_calls, input_tokens, output_tokens, wall_seconds } = meter;
    return { model_calls, input_tokens, output_tokens, wall_seconds };
  }
  return meter;
}

export function taskLimit(spec: TaskSpec, parent: AgentBudget): AgentBudget {
  const limit = {
    model_calls: usesModel(spec) ? 3 : 0,
    tool_calls: usesTool(spec) ? 3 : 0,
    input_tokens: usesModel(spec) ? 98304 : 0,
    output_tokens: usesModel(spec) ? 12288 : 0,
    wall_seconds: 300,
    ...spec.budget,
  };
  for (const field of fields) limit[field] = Math.min(limit[field], parent[field]);
  return limit;
}

export function sum(values: Partial<AgentBudget>[]): AgentBudget {
  const result = { ...zero };
  for (const part of values) for (const field of fields) result[field] += part[field] ?? 0;
  return result;
}

export function reportUsage(prior: Partial<AgentBudget>, current: Partial<AgentBudget>) {
  const usage = { ...prior };
  for (const field of fields) {
    if (current[field] != null) usage[field] = (prior[field] ?? 0) + current[field]!;
  }
  return usage;
}

/** Reserve atomically under the group lock. A tool-using model node delegates
 * a sub-budget to TaskLedger. A lost receipt keeps the entire reservation. */
export function reserve(
  spec: TaskSpec, limit: AgentBudget, charged: Partial<AgentBudget>,
  parent: AgentBudget, total: AgentBudget,
): AgentBudget | null {
  const available = (field: keyof AgentBudget) =>
    Math.min(limit[field] - (charged[field] ?? 0), parent[field] - total[field]);
  const turns = spec.model_tools ? Math.min(3, available('model_calls')) : Number(usesModel(spec));
  const calls = spec.model_tools ? Math.min(3, available('tool_calls')) : Number(usesTool(spec));
  // Each selected action must produce a result before the model can finish.
  // Leave temporary reservations to the scheduler and check retries as well.
  if (spec.model_tools && (turns < 2 || calls < spec.model_tools.length)) return null;
  const needed = {
    model_calls: turns,
    tool_calls: calls,
    input_tokens: turns ? Math.min(available('input_tokens'), 32768 * turns) : 0,
    output_tokens: turns ? Math.min(available('output_tokens'), 4096 * turns) : 0,
    wall_seconds: available('wall_seconds'),
  };
  if (needed.model_calls > available('model_calls') || needed.tool_calls > available('tool_calls')
    || needed.wall_seconds < 1 || (usesModel(spec) && (needed.input_tokens < 1 || needed.output_tokens < 1))) return null;
  return needed;
}

export function settleUsage(
  reserved: AgentBudget, actual: Partial<AgentBudget> = {}, seconds: number,
  succeeded: boolean,
): { bill: AgentBudget; usage: Partial<AgentBudget> } {
  const usage: Partial<AgentBudget> = { wall_seconds: Math.max(0, Math.ceil(seconds)) };
  for (const field of fields) {
    if (field === 'wall_seconds') continue;
    const value = actual[field];
    if (value != null) {
      if (!Number.isSafeInteger(value) || value < 0 || value > reserved[field])
        throw new HttpError(409, 'budget_exhausted', '执行器回报的用量超出本次预留预算');
      usage[field] = value;
    }
  }
  if (succeeded && reserved.model_calls && (usage.input_tokens == null || usage.output_tokens == null))
    throw new HttpError(409, 'usage_missing', '模型没有回报实际用量');
  if (succeeded && usage.wall_seconds! > reserved.wall_seconds)
    throw new HttpError(409, 'budget_exhausted', '执行时间超出预算');
  // Only an explicit failure receipt from the trusted host can confirm
  // that a call never left the service. Missing telemetry gets no refund.
  const notSent = !succeeded && usage.model_calls === 0
    && !usage.input_tokens && !usage.output_tokens;
  // Only a complete, metered sequence may refund unused calls. The existing
  // single-turn hosts can omit individual counters on failure.
  const sequence = reserved.model_calls > 1 && reserved.tool_calls > 0;
  const complete = usage.model_calls != null && usage.tool_calls != null &&
    usage.input_tokens != null && usage.output_tokens != null;
  if (sequence && succeeded && (!complete || !usage.model_calls))
    throw new HttpError(409, 'usage_missing', '模型工具调用缺少完整的回执');
  const bill = {
    ...reserved, ...usage,
    model_calls: sequence && complete ? usage.model_calls! : notSent ? 0 : reserved.model_calls,
    tool_calls: sequence && complete ? usage.tool_calls! : !succeeded && usage.tool_calls === 0 ? 0 : reserved.tool_calls,
    input_tokens: notSent ? 0 : usage.input_tokens ?? reserved.input_tokens,
    output_tokens: notSent ? 0 : usage.output_tokens ?? reserved.output_tokens,
    wall_seconds: Math.min(reserved.wall_seconds, usage.wall_seconds!),
  };
  return { bill, usage };
}
