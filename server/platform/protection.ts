import type { PoolClient } from '../db.js';
import type { Version } from '../runs/versions.js';
import { editBlocked, moveProtection, reviewChanges, type ProtectedRange } from './changes.js';
import { asText, pinnedVersion, versionBytes } from './versions.js';

export async function protections(client: PoolClient, head: Version) {
  const policy = (await client.query<{ revision: number; ranges: ProtectedRange[]; version_id: string }>(
    'SELECT revision,ranges,version_id FROM agent_protection WHERE artifact_id=$1', [head.artifact_id],
  )).rows[0];
  if (!policy) return { revision: 0, ranges: [] };
  const { revision, ranges, version_id } = policy;
  if (!ranges.length || version_id === head.id) return { revision, ranges };
  const previous = await pinnedVersion(client, head.project_id, version_id);
  return { revision, ranges: moveProtection(ranges, asText(await versionBytes(client, previous)),
    asText(await versionBytes(client, head))) };
}

/** Runs after the head CAS has serialized all rule edits. Use stored bytes.
 * Manual uploads are allowed to change text; an ambiguous re-anchor blocks automation. */
export async function guardReplacement(client: PoolClient, draft: Version) {
  if (!draft.parent_id) return;
  const parent = await pinnedVersion(client, draft.project_id, draft.parent_id);
  if (parent.artifact_id !== draft.artifact_id) throw editBlocked();
  // seal() has already checked object and file rules under this head lock.
  const { ranges } = await protections(client, parent);
  if (!ranges) throw editBlocked();
  if (!ranges.length || draft.sha256 === parent.sha256) return;
  const before = asText(await versionBytes(client, parent));
  const after = asText(await versionBytes(client, draft));
  if (reviewChanges(before, after, before, ranges).groups.some(group => group.reason)) throw editBlocked();
}
