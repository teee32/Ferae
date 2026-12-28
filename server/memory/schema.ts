import { z } from 'zod';
import { HttpError } from '../errors.js';
import { validTaskJson } from '../research/task-json.js';

export const id = z.uuid().toLowerCase();
export const version = z.int().positive().max(2147483647);
const settingsVersion = z.int().min(0).max(2147483647);
export const timestamp = z.iso.datetime({ offset: true }).refine(t => !t.startsWith('0000-') && Number.isFinite(Date.parse(t)));
const revisions = z.array(id).max(32).refine(v => new Set(v).size === v.length);
export const itemPin = z.strictObject({ id, version });
export const memoryRequest = z.strictObject({
  mode: z.enum(['off', 'auto', 'selected']).optional(),
  agent_id: id.optional(),
  items: z.array(itemPin).min(1).max(8).optional(),
}).refine(s => (s.mode === 'selected') === !!s.items && !(s.mode === 'off' && s.agent_id)
  && (!s.items || new Set(s.items.map(item => item.id)).size === s.items.length));
export type MemoryRequest = z.infer<typeof memoryRequest>;
export const targetKind = z.enum(['conversation', 'message', 'checkpoint', 'agent_job']);
export type MemoryKind = z.infer<typeof targetKind>;
export type MemoryTarget = { kind: MemoryKind; id: string };
export type MemoryAudience = { projectId?: string; providerRevisionId: string; selection?: MemoryRequest };

export const settings = z.strictObject({
  version: settingsVersion, enabled: z.boolean(), auto_capture: z.boolean(),
  background: z.boolean(), learn_from_tasks: z.boolean(), across_projects: z.boolean(),
  include_shared: z.boolean(), token_budget: z.int().min(64).max(2048), provider_revision_ids: revisions,
});
export const configure = settings.omit({ version: true }).partial().extend({ expected_version: settingsVersion });
export type Settings = z.infer<typeof settings>;

const short = z.string().trim().min(1).max(80);
export const agentDetails = z.strictObject({
  name: short, role: short.optional(), template_key: short.optional(), template_version: short.optional(),
});
export const createAgent = agentDetails.extend({ copy_from: itemPin.optional() });
export const editAgent = agentDetails.partial().extend({ expected_version: version });
export const expected = z.strictObject({ expected_version: version });
export const agent = z.strictObject({
  id, version, name: short, role: short, template_key: short.nullable(), template_version: short.nullable(),
  created_at: timestamp, updated_at: timestamp,
});
export type Agent = z.infer<typeof agent>;

export const category = z.enum(['preference', 'profile', 'goal', 'decision', 'hypothesis', 'method', 'lesson', 'observation']);
export const policy = z.enum(['auto', 'selected', 'local']);
export const origin = z.enum(['manual', 'explicit', 'inferred', 'import', 'agent', 'source', 'outcome']);
export const status = z.enum(['confirmed', 'pending', 'superseded']);
export const slot = z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9_.-]{0,47}$/);
const importance = z.int().min(1).max(5);
const content = z.string().trim().min(1).max(2000);
const block = z.strictObject({ kind: z.literal('block'), document_id: id, revision_id: id, source_block_id: id });
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const knowledge = z.strictObject({ kind: z.literal('knowledge'), entry_id: id, version, content_hash: hash });
export const sourceInput = z.discriminatedUnion('kind', [block, knowledge]);
export const outcome = z.strictObject({
  kind: z.literal('outcome'), job_ids: z.array(id).min(1).max(16), cursors: z.array(z.string().regex(/^\d+$/)).min(1).max(16),
  task: z.enum(['research_task', 'workflow', 'agent_task', 'external_run']),
  result: z.enum(['succeeded', 'failed']), method: z.string(), reason: z.string(),
});
export const source = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('manual') }), z.strictObject({ kind: z.literal('import') }),
  z.strictObject({ kind: z.literal('agent') }),
  z.strictObject({ kind: z.literal('conversation'), id }), z.strictObject({ kind: z.literal('message'), id }),
  block.extend({ fingerprint: hash, source_fingerprint: z.string().min(1), content_hash: hash }),
  knowledge, outcome,
]);
export type Source = z.infer<typeof source>;

const scope = { project_id: id.optional(), agent_id: id.optional() };
export const fields = z.strictObject({
  content, category, slot: slot.nullable().optional(), importance: importance.optional(),
  policy: policy.optional(), expires_at: timestamp.nullable().optional(),
});
export const retain = fields.extend({
  ...scope, confirmed: z.boolean().optional(), source: sourceInput.optional(),
});
export const edit = fields.partial().extend({ expected_version: version });
export const review = expected.extend({ action: z.enum(['confirm', 'reject']), replace: itemPin.optional() });
export const share = expected.extend({
  action: z.enum(['share', 'withdraw']), expected_sharing_version: settingsVersion.optional(), provider_revision_ids: revisions.optional(),
});
export const sharing = z.strictObject({ id, version, project_id: id, provider_revision_ids: revisions, created_at: timestamp });
export const versionView = z.strictObject({
  version, category, slot: slot.nullable(), importance, status, policy, content, expires_at: timestamp.nullable(), created_at: timestamp,
});
export const item = versionView.extend({
  id, project_id: id.nullable(), agent_id: id.nullable(), scope: z.enum(['user', 'agent', 'project', 'agent_project', 'shared']),
  origin, source, updated_at: timestamp, expired: z.boolean(), confidence: z.int().min(0).max(100),
  occurrences: z.int().positive(), use_count: z.int().nonnegative(), last_used_at: timestamp.nullable(),
  sharing_version: settingsVersion.nullable(), indexed: z.boolean(), replaces: id.nullable(), conflict: itemPin.nullable(), share: sharing.nullable(),
});
export const removal = z.strictObject({ id, version, status: z.enum(['forgotten', 'rejected']) });
export type Item = z.infer<typeof item>;
export type Retain = z.infer<typeof retain>;
export type Edit = z.infer<typeof edit>;
export type Review = z.infer<typeof review>;
export type Share = z.infer<typeof share>;

export const page = z.strictObject({ limit: z.int().min(1).max(50).optional(), offset: z.int().min(0).max(1000000).optional() });
export const search = page.extend({
  ...scope, q: z.string().trim().min(1).max(1000).optional(), status: status.optional(),
  category: category.optional(), shared: z.boolean().optional(), expired: z.boolean().optional(),
});
export const recall = z.strictObject({
  ...scope, q: z.string().trim().min(1).max(1000), limit: z.int().min(1).max(8).optional(),
  token_budget: z.int().min(64).max(2048).optional(), mode: z.enum(['fulltext', 'semantic', 'hybrid']).optional(),
  provider_revision_id: id.optional(), items: memoryRequest.shape.items,
});
export const indexItem = expected.extend({ provider_revision_id: id });
export const reason = z.enum(['fulltext', 'semantic', 'hybrid', 'preference', 'selected', 'inherited', 'capture']);
export const usage = itemPin.extend({ relation: z.enum(['direct', 'inherited', 'capture']), reason, tokens: z.int(), position: z.int() });
export const hit = z.strictObject({ item, reason, tokens: z.int().nonnegative() });
export const reflected = z.strictObject({ items: z.array(hit), tokens: z.int().nonnegative(), mode: z.enum(['fulltext', 'semantic', 'hybrid', 'selected']) });
export type Search = z.infer<typeof search>;
export type Recall = z.infer<typeof recall>;
export type Usage = z.infer<typeof usage>;
export type Hit = z.infer<typeof hit>;

export function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success || !validTaskJson(raw)) throw new HttpError(400, 'invalid_memory', '请检查记忆字段、版本和作用范围');
  return result.data;
}

export const missing = () => new HttpError(404, 'memory_not_found', '记忆或来源不可用');
export const conflict = () => new HttpError(409, 'memory_conflict', '记忆、候选或配置版本已变化，请重新读取');
export const stale = () => new HttpError(409, 'memory_unavailable', '记忆已变更、过期或未授权用于当前任务');
export const invalid = () => new HttpError(400, 'invalid_memory', '记忆内容、来源或使用范围不符合要求');
