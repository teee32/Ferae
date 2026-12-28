import type { Executor } from '../../../runs/executor.js';
import type { User } from '../../../types.js';
import { enqueueJob, previousRequest } from '../../enqueue.js';
import { canonicalJson, digest } from '../../text.js';
import { base } from './contracts.js';
import type { Launch } from './definition.js';
import { prepare } from './store.js';

/** Preserve the interactive route's original request fingerprint. Delegation is
 * supplied only by the separately authenticated bearer operation. */
export async function launchDiagram(
  user: User,
  project: string,
  body: Launch,
  key: string,
  executors: readonly Executor[],
  clientId?: string,
) {
  const fingerprint = digest(canonicalJson({ route: '/api/v1' + base, project, body, clientId }));
  const previous = await previousRequest(user, key, fingerprint);
  if (previous) return previous;
  const plan = await prepare(user, project, body, executors);
  if (clientId) {
    const { checkDelegatedPlan } = await import('../../../external/workflow-policy.js');
    await checkDelegatedPlan(user, project, clientId, plan);
  }
  return enqueueJob(user, {
    kind: 'workflow',
    project_id: project,
    payload: { ...plan, ...(clientId && { external_client_id: clientId }) },
    idempotency_key: key,
    request_fingerprint: fingerprint,
  });
}
