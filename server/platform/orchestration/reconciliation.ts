import { maxAttempts } from './policy.js';
import type { TaskRow } from './store.js';
import type { AgentBudget, AgentHost, Reconciliation } from './types.js';

/** Single-turn and tool-using hosts can conservatively charge a definitive
 * provider refusal without a token count. The model reservation remains
 * charged, but the host knows exactly which local tools actually ran. */
const definitiveResponses = new Set([
  'model_auth_failed', 'model_rate_limit', 'model_request_rejected',
  'empty_model_response', 'invalid_model_turn', 'usage_missing', 'model_incomplete',
]);

export function receivedModelResponse(code?: string | null) {
  return definitiveResponses.has(code ?? '');
}

export function missingModelReceipt(
  charged: Partial<AgentBudget>, measured: Partial<AgentBudget>, code?: string | null,
) {
  return (charged.model_calls ?? 0) > (measured.model_calls ?? 0) && !receivedModelResponse(code);
}

/** A failed access check is terminal for the worker but not proof that a
 * non-idempotent model call was never delivered. Older rows have only the
 * cumulative counters. When in doubt, do not recreate the same operation. */
export function unresolvedModel(task: TaskRow) {
  return task.phase === 'failed' && !!task.spec.provider_id && !task.pin.idempotent
    && (task.progress.unconfirmed_model ?? missingModelReceipt(task.charged, task.usage, task.error_code));
}

/** A mixed host can provide lookup for just one adapter. Do not treat an
 * unqueryable run as a missing receipt: "missing" can authorize a replay. */
export function hasReceiptChannel(
  host: AgentHost | undefined, task: Pick<TaskRow, 'spec' | 'pin'>,
): host is AgentHost & Required<Pick<AgentHost, 'lookup'>> {
  return !!host?.lookup && (!host.canLookup || host.canLookup(task.spec, task.pin));
}

/** Project the same decision into the API and the retry guard. Private pins
 * never leave the host. Re-evaluate at action time even on a fresh snapshot. */
export function reconciliation(host: AgentHost | undefined, task: TaskRow): Reconciliation {
  if (!hasReceiptChannel(host, task) || !task.reservation || !task.reserved_at) return { mode: 'unavailable' };
  const end = task.reserved_at.getTime() + task.reservation.wall_seconds * 1000;
  if (end <= Date.now()) return { mode: 'expired' };
  return {
    mode: task.pin.idempotent && task.submissions < maxAttempts ? 'lookup_or_replay' : 'lookup',
    expires_at: new Date(end).toISOString(),
  };
}
