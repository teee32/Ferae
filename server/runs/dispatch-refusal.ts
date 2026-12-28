import { HttpError } from '../errors.js';

// Mark a refusal to continue a reserved dispatch. A rejected result can have
// the same public error code, but must not trigger another remote operation.
export class DispatchRefused extends HttpError {}

// These failures may invalidate a reservation after the remote host already
// started the process. The broker can only cancel the original operation.
export const authorizationFailures = ['access_changed', 'approval_required', 'approval_changed', 'knowledge_changed'];

export function checkDispatchEnabled(enabled: boolean, message = '执行环境已停用') {
  if (!enabled) throw new DispatchRefused(409, 'tool_unavailable', message);
}
