import { z } from 'zod';
import type { PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { enabled, invalid, reviewFile, type Installation } from '../plugins/store.js';
import { digest } from '../research/text.js';

export const frontendGrant = z.strictObject({
  sha256: z.string().regex(/^[0-9a-f]{64}$/), tools: z.array(z.string().min(1).max(80)).max(64),
});
export const executionGrant = z.strictObject({
  tools: z.array(z.string().min(1).max(64)).min(1).max(64),
  environments: z.array(z.enum(['bubblewrap', 'workspace', 'container', 'vm'])).min(1).max(4),
});
export interface PlatformGrants {
  frontend?: z.infer<typeof frontendGrant>;
  execution?: z.infer<typeof executionGrant>;
}
export const pluginDenied = () => new HttpError(409, 'plugin_not_enabled', '插件已停用、缺少授权或版本已变更');

export async function verifyFrontendGrant(i: Pick<Installation, 'model' | 'files' | 'digest'>, grant: NonNullable<PlatformGrants['frontend']>) {
  const domain = i.model.domain;
  const path = domain?.frontend;
  if (!domain || !path?.endsWith('.js') || grant.tools.some(tool => !domain.tools.some(t => t.name === tool))
    || domain.tools.some(t => t.required && !grant.tools.includes(t.name))
    || new Set(grant.tools).size !== grant.tools.length || domain.capabilities.some(c => c.required)) {
    throw invalid('请检查 Worker 入口、工具与所需宿主能力');
  }
  const file = i.files.find(f => f.path === path);
  if (!file || file.sha256 !== grant.sha256 || file.size > 512 * 1024) throw invalid('前端入口文件不匹配或过大');
  const source = await reviewFile(i, path);
  if (digest(source) !== grant.sha256) throw invalid('前端资源摘要校验失败，请使用无 BOM 的 UTF-8');
  return source;
}

/** Run the check under the dispatch/publication transaction. Ordinary runs have no plugin pin. */
export async function checkFrontendRun(client: PoolClient, job: string): Promise<string | undefined> {
  const row = (await client.query(`SELECT installation_id,package_id,grant_revision,sha256
    FROM plugin_frontend_runs WHERE job_id=$1`, [job])).rows[0];
  if (!row) return;
  if (!enabled() || !(await client.query(`SELECT id FROM plugin_installations
    WHERE id=$1 AND state='enabled' AND package_id=$2 AND grant_revision=$3
      AND permissions->'frontend'->>'sha256'=$4 FOR SHARE`,
  [row.installation_id, row.package_id, row.grant_revision, row.sha256])).rowCount) throw pluginDenied();
  return row.installation_id;
}
