import type { z } from 'zod';
import { db } from '../db.js';
import { HttpError } from '../errors.js';
import { grantedSkill } from '../plugins/skills.js';
import { normalizeSkill, stripShell } from '../plugins/skill-text.js';
import { enabled, installation, requirePlugins, type Installation } from '../plugins/store.js';
import { validTaskJson } from '../research/task-json.js';
import { canonicalJson, digest } from '../research/text.js';
import type { User } from '../types.js';
import { hasLiteralCredential } from './execution/credentials.js';
import { checkSkillInput, type skillRequest } from './orchestration/policy.js';
import type { AgentAuthorization, AgentPin, AgentRequest, TaskSpec } from './orchestration/types.js';
import { pluginDenied } from './plugin-grants.js';

type Selection = NonNullable<TaskSpec['skill']>;
type SkillGrant = Pick<Installation, 'id' | 'state' | 'grant_revision' | 'package_id' | 'digest' | 'catalog_digest' | 'prepared_digest'>;

// No file index, script, body or manager-only configuration in discovery.
export async function skillOptions(user: User) {
  if (!enabled()) return [];
  const { rows } = await db.query<{
    installation_id: string; package_id: string; grant_revision: number; slug: string; name: string; description: string;
  }>(`SELECT i.id AS installation_id,i.package_id,i.grant_revision,i.slug,s->>'name' AS name,
      left(s->>'description',1024) AS description
    FROM plugin_installations i JOIN plugin_packages p ON i.package_id=p.id AND i.workspace_id=p.workspace_id
    CROSS JOIN LATERAL jsonb_array_elements(p.model->'skills') s
    WHERE i.workspace_id=$1 AND i.state='enabled' AND i.catalog_digest IS NOT NULL
      AND i.permissions->'skills' ? (s->>'name') AND s->>'invocation' IN ('both','user')
    ORDER BY i.slug,s->>'name'`, [user.workspace_id]);
  return rows.filter(row => !hasLiteralCredential(row.name) && !hasLiteralCredential(row.description));
}

function binding(i: SkillGrant) {
  return digest(canonicalJson([i.id, i.package_id, i.digest, i.grant_revision, i.prepared_digest, i.catalog_digest]));
}

async function read(user: User, input: z.infer<typeof skillRequest>) {
  requirePlugins(user);
  checkSkillInput(input);
  const i = await installation(user, input.installation_id);
  if (i.state !== 'enabled' || !i.catalog_digest || i.package_id !== input.package_id ||
      i.grant_revision !== input.grant_revision) throw pluginDenied();
  const skill = grantedSkill(i, input.name, true);
  // Preview and execution expand the same bytes. A plugin never needs a
  // Reading session, job identifier, real path, shell or supporting files.
  const body = stripShell(skill.body).text;
  const text = normalizeSkill(body, input.arguments ?? [], skill.arguments, '[private]', skill.dir);
  if (!validTaskJson(text) || hasLiteralCredential(text))
    throw new HttpError(400, 'agent_sensitive_input', '技能内容不可用或含疑似凭据');
  if (Buffer.byteLength(text) > 24576)
    throw new HttpError(413, 'skill_too_large', '技能展开后超过 24 KiB，无法完整提供给单次模型任务');
  const sha256 = digest(text);
  return {
    preview: { selection: { ...input, sha256 }, qualified: i.slug + ':' + skill.name, text },
    grant: { installation_digest: i.digest, plugin_revision: i.grant_revision, package_id: i.package_id, skill_binding: binding(i) },
  };
}

export async function previewSkill(user: User, input: z.infer<typeof skillRequest>) {
  return (await read(user, input)).preview;
}

export async function pinSkill(user: User, selection: Selection) {
  const { preview, grant } = await read(user, selection);
  if (preview.selection.sha256 !== selection.sha256) throw pluginDenied();
  return grant;
}

function sameGrant(i: SkillGrant, pin: AgentPin, selection: Selection) {
  return i.state === 'enabled' && i.digest === pin.installation_digest && i.package_id === pin.package_id &&
    i.package_id === selection.package_id && i.grant_revision === pin.plugin_revision &&
    i.grant_revision === selection.grant_revision && binding(i) === pin.skill_binding;
}

// Acquire shared locks with the project and model grant through publication.
// Heartbeats check only the grant, never the untrusted package payload.
export async function authorizeSkill({ client, user, task, pin }: AgentAuthorization) {
  requirePlugins(user);
  if (!client || !task.skill || task.kind !== 'model' || task.model_tools || !task.approval) throw pluginDenied();
  const { rows: [i] } = await client.query<SkillGrant>(`
    SELECT i.id,i.state,i.grant_revision,i.package_id,p.digest,i.catalog_digest,i.prepared_digest
    FROM plugin_installations i JOIN plugin_packages p ON p.id=i.package_id AND p.workspace_id=i.workspace_id
    WHERE i.workspace_id=$1 AND i.id=$2 AND i.permissions->'skills' ? $3
    FOR SHARE OF i,p`, [user.workspace_id, task.skill.installation_id, task.skill.name]);
  if (!i || !sameGrant(i, pin, task.skill)) throw pluginDenied();
}

export async function loadSkill(request: AgentRequest, charge: () => void) {
  const { user, task: { skill }, pin, steps, signal } = request;
  if (!skill || !steps) throw pluginDenied();
  let text: string | undefined;
  await steps.run({
    kind: 'skill', tool: 'skill.load', evidence: 'none', idempotent: true,
    input: { name: skill.name, sha256: skill.sha256 },
    pins: { installation_id: skill.installation_id, package_id: skill.package_id,
      grant_revision: skill.grant_revision, installation_digest: pin.installation_digest },
  }, () => ({ tool_calls: 1 }), async () => {
    charge();
    const { preview, grant } = await read(user, skill);
    signal.throwIfAborted();
    if (grant.skill_binding !== pin.skill_binding || preview.selection.sha256 !== skill.sha256) throw pluginDenied();
    text = preview.text;
    // The durable ledger carries only the identity and measured size. A
    // past receipt can never be used to rehydrate a now-revoked skill.
    return { output: { sha256: skill.sha256, bytes: Buffer.byteLength(text) } };
  });
  if (text === undefined) throw pluginDenied();
  return text;
}
