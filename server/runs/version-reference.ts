import { config } from '../config.js';
import type { Version } from './versions.js';

/** Link to the immutable, permission-checked API resource from any Markdown client. */
export function versionReference(version: Pick<Version, 'id' | 'artifact_id' | 'kind'>) {
  const url = new URL('/api/v1/artifact-versions/' + version.id, config.publicOrigin);
  return `[${version.kind} · ${version.artifact_id} · ${version.id}](${url.href})`;
}
