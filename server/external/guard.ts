import type { PoolClient } from '../db.js';
import type { Rule } from '../constraints/rules.js';
import { HttpError } from '../errors.js';

export const externalScopes = [
  'project.read', 'file.read', 'file.publish', 'file.propose', 'run.submit', 'run.read', 'run.cancel', 'approval.request',
  'knowledge.search', 'knowledge.propose', 'constraint.read', 'constraint.propose', 'handoff.read', 'workflow.run',
] as const;
export type ExternalScope = typeof externalScopes[number];
export type ToolBinding = { tool: string; version: string; environment: string };
export type DiagramPin = { template_id: string; version: number };
export type Grant = {
  id: string; project_id: string; user_id: string;
  scopes: ExternalScope[]; version_ids: string[]; output_kinds: string[]; tools: ToolBinding[];
  workflows: DiagramPin[];
};
type Operation = Partial<ToolBinding> & {
  kind: string;
  input_version_ids: string[];
  artifact_id?: string | null;
  expected_version_id?: string | null;
};

export const denied = () => new HttpError(403, 'external_denied', '超出外部客户端的授权范围');

/** The same visibility rule applies to both sides of an external proposal.
 * An opaque identifier from a redacted list is not a writable reference. */
export function readableRule(rule: Rule, versions: readonly string[], artifacts: ReadonlySet<string>) {
  return (!rule.scope.artifact_id || artifacts.has(rule.scope.artifact_id.toLowerCase())) &&
    (rule.check.type !== 'input_version' || versions.includes(rule.check.version_id.toLowerCase()));
}

/** Revocation is serialized by the grant lock. The clock can still advance
 * during policy checks or a wait for the artifact head. */
export async function checkClientExpiry(client: PoolClient, id: string) {
  if (!(await client.query(
    'SELECT 1 FROM external_clients WHERE id=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()', [id],
  )).rowCount) throw denied();
}

export function matchesTool(tools: ToolBinding[], operation: Partial<ToolBinding>) {
  return tools.some(({ tool, version, environment }) =>
    operation.tool === tool && operation.version === version && operation.environment === environment);
}

/** Call under the existing user/project locks, again at dispatch and publication.
 * The row lock serializes revocation with the protected write. Tokens never enter jobs. */
export async function requireExternalClient(
  client: PoolClient, clientId: string, userId: string, projectId: string, scope: ExternalScope,
  operation?: Operation,
): Promise<void> {
  const grant = await lockExternalGrant(client, clientId, userId, projectId, scope);
  if (scope === 'run.submit' || scope === 'file.publish') assertOperation(grant, scope, operation);
}

export function assertOperation(grant: Grant, scope: 'run.submit' | 'file.publish', operation?: Operation) {
  if (!operation || !grant.output_kinds.includes(operation.kind) || operation.artifact_id || operation.expected_version_id ||
      !operation.input_version_ids.length || operation.input_version_ids.some(id => !grant.version_ids.includes(id))) {
    throw denied();
  }
  if (scope === 'run.submit' && !matchesTool(grant.tools, operation)) throw denied();
}

// A machine registered later under an old global tool label is outside
// the grant. Deployment contents cannot change under a registered pin.
// Return only the original public triples, never the private connection.
export const grantedTools = `(SELECT coalesce(jsonb_agg(t.value ORDER BY t.n),'[]'::jsonb)
  FROM jsonb_array_elements(c.tools) WITH ORDINALITY AS t(value,n)
  LEFT JOIN executor_bindings b ON b.user_id=c.user_id AND b.project_id=c.project_id
    AND b.tool=t.value->>'tool' AND b.version=t.value->>'version' AND b.environment=t.value->>'environment'
  WHERE b.environment_id IS NULL OR c.executor_pins @> jsonb_build_array(
    jsonb_build_array(b.tool,b.version,b.environment,b.environment_id))) AS tools`;

/** Reauthorize a read before returning bytes or operation metadata. */
export async function lockExternalGrant(
  client: PoolClient, clientId: string, userId: string, projectId: string, scope: ExternalScope,
): Promise<Grant> {
  const grant = (await client.query<Grant>(`SELECT c.id,c.project_id,c.user_id,c.scopes,c.version_ids,c.output_kinds,${grantedTools},c.workflows
    FROM external_clients c
    JOIN users u ON u.id=c.user_id AND u.active
    JOIN projects p ON p.id=c.project_id AND p.workspace_id=u.workspace_id AND p.status='active'
    WHERE c.id=$1 AND c.user_id=$2 AND c.project_id=$3 AND $4=ANY(c.scopes)
      AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp() FOR SHARE OF c`,
  [clientId, userId, projectId, scope])).rows[0];
  if (!grant) throw denied();
  return grant;
}

export function assertWorkflow(grant: Grant, pin: DiagramPin) {
  if (!grant.workflows.some(w => w.template_id.toLowerCase() === pin.template_id.toLowerCase() &&
      w.version === pin.version)) throw denied();
}

export async function lockWorkflow(client: PoolClient, clientId: string, user: string, project: string, pin: DiagramPin) {
  assertWorkflow(await lockExternalGrant(client, clientId, user, project, 'workflow.run'), pin);
}
