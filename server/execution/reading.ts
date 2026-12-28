import type { User } from '../types.js';
import { inProject } from '../research/science/evidence.js';
import { uuid } from '../validation.js';
import { HttpError } from '../errors.js';
import { LinuxEnvironment, type AuthorizedBinding } from './environment.js';

/** Call only for the current user's explicitly chosen execution environment. */
export function readingEnvironment(user: User, projectId: string, selected: string, beforeSend?: () => Promise<void>) {
  return new LinuxEnvironment(async id => {
    if (id !== selected) throw new HttpError(404, 'environment_unknown', '未知环境');
    return inProject(user, uuid(projectId), true, async ({ client }) => {
      const { rows } = await client.query<AuthorizedBinding>(`SELECT id, owner_id AS owner, target, mode, directory
        FROM research_environments WHERE id=$1 AND project_id=$2 AND owner_id=$3 AND deleted_at IS NULL FOR SHARE`,
      [uuid(id), projectId, user.id]);
      if (!rows[0]) throw new HttpError(404, 'environment_unknown', '未知环境');
      return rows[0];
    });
  }, beforeSend);
}
