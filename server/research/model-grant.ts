import { assertProviderAccess, type ResolvedProvider } from '../credentials/runtime.js';
import { temporaryKeys } from '../credentials/store.js';
import type { PoolClient } from '../db.js';
import { HttpError } from '../errors.js';

/** Call with the job already locked, after any other blocking publication
 * step. Validate the exact model grant, including grants restricted to this
 * job. Re-evaluate deadlines after acquiring the grant and profile locks. */
export async function lockJobGrant(client: PoolClient, jobId: string, provider: ResolvedProvider): Promise<void> {
  const { rows: [grant] } = await client.query<{ mode: string }>(`WITH held AS MATERIALIZED (
      SELECT g.mode,g.expires_at FROM execution_grants g
      JOIN provider_profiles p ON p.id=g.provider_id JOIN users creator ON creator.id=g.created_by
      JOIN research_jobs j ON j.id=$1 AND j.user_id=$5 AND j.provider_revision_id=g.revision_id
      WHERE g.id=$2 AND g.revision_id=$3 AND p.id=$4 AND (j.provider_id IS NULL OR j.provider_id=p.id)
        AND p.workspace_id=j.workspace_id AND (p.scope='workspace' OR p.owner_id=j.user_id)
        AND p.deleted_at IS NULL AND creator.active AND g.revoked_at IS NULL
        AND (g.job_id IS NULL OR (g.job_id=j.id AND g.created_by=j.user_id))
      FOR SHARE OF g,p,creator
    ) SELECT mode FROM held WHERE expires_at IS NULL OR expires_at>clock_timestamp()`,
  [jobId, provider.grant_id, provider.revision_id, provider.profile_id, provider.user_id]);
  if (!grant || (grant.mode === 'temporary' && (temporaryKeys.get(provider.grant_id)?.expires ?? 0) <= Date.now())) {
    throw new HttpError(409, 'authorization_required', '执行授权已撤销或失效');
  }
}

/** Watch the selected grant only during model I/O. Never switch grants or
 * hold a transaction open. A late reply still needs lockJobGrant at commit. */
export async function withLiveJobGrant<T>(
  provider: ResolvedProvider, signal: AbortSignal, invoke: (signal: AbortSignal) => Promise<T>,
  interrupted?: () => HttpError,
): Promise<T> {
  const stop = new AbortController();
  const active = AbortSignal.any([signal, stop.signal]);
  let checking: Promise<void> | undefined;
  const watch = setInterval(() => {
    if (checking || active.aborted) return;
    checking = assertProviderAccess(provider)
      .catch(error => stop.abort(error))
      .finally(() => { checking = undefined; });
  }, 500);
  try {
    return await invoke(active);
  } catch (error) {
    // Preserve an admission refusal, metered invalid turn, or cancellation
    // by the caller. Tool calls report model_cancelled explicitly. The plain
    // model SDK may wrap its abort as a transport failure.
    const cancelled = error === active.reason || (error instanceof Error && error.name === 'AbortError')
      || (error instanceof HttpError && (error.code === 'model_cancelled'
        || (!interrupted && error.code === 'model_request_failed')));
    if (cancelled && stop.signal.aborted && active.reason === stop.signal.reason) {
      const reason = stop.signal.reason;
      if (interrupted && reason instanceof HttpError && reason.code === 'authorization_required') throw interrupted();
      throw reason;
    }
    throw error;
  } finally {
    clearInterval(watch);
    await checking;
  }
}
