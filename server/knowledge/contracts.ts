import { z } from 'zod';
import { HttpError } from '../errors.js';
import { validTaskJson } from '../research/task-json.js';
import type { ContractMap } from '../api-schema.js';

const id = z.uuid();
const version = z.int().positive().max(2147483647);
export const knowledgePins = z.array(z.strictObject({
  entry_id: id, version, content_hash: z.string().regex(/^[a-f0-9]{64}$/),
})).min(1).max(4).refine(items => new Set(items.map(item => item.entry_id.toLowerCase())).size === items.length);
export const selectedKnowledge = knowledgePins.transform(items =>
  items.map(pin => ({ ...pin, entry_id: pin.entry_id.toLowerCase() })));
export type SelectedKnowledge = z.infer<typeof selectedKnowledge>;
const timestamp = z.iso.datetime({ offset: true }).refine(value => !value.startsWith('0000-') && Number.isFinite(Date.parse(value)));
const scope = z.string().trim().min(1).max(80);
const hash = z.string().min(1).max(256);
const block = z.strictObject({
  kind: z.literal('block'), document_id: id, revision_id: id, source_block_id: id,
  source_fingerprint: hash.optional(), content_hash: hash.optional(),
});
const artifact = z.strictObject({ kind: z.literal('version'), version_id: id });
const run = z.strictObject({ kind: z.literal('run'), run_id: id });
const source = z.discriminatedUnion('kind', [block, artifact, run]);
const pin = z.discriminatedUnion('kind', [
  block.extend({
    source_fingerprint: hash, content_hash: hash, locator_hash: hash,
    title: z.string().optional(), quote: z.string().optional(),
    locator: z.record(z.string(), z.unknown()).optional(),
  }),
  artifact.extend({ artifact_id: id, sha256: hash }),
  run.extend({ event_cursor: z.string(), status: z.enum(['succeeded', 'failed', 'cancelled']) }),
]);

export const proposal = z.strictObject({
  entry_id: id.optional(), expected_version: version.optional(),
  title: z.string().trim().min(1).max(240), content: z.string().trim().min(1).max(16000),
  scope: scope.optional(), sources: z.array(source).max(16).optional(),
  conflict: z.string().trim().max(1000).optional(), expires_at: timestamp.nullable().optional(),
});
export const review = z.strictObject({
  expected_version: version, action: z.enum(['approve', 'reject', 'archive']),
  note: z.string().trim().max(1000).optional(),
});
export const indexing = z.strictObject({ version, provider_id: id.optional() });
export const search = z.strictObject({
  q: z.string().trim().max(1000).optional(), scope: scope.optional(),
  entry_ids: z.array(id).min(1).max(100).optional(),
  min_version: version.optional(), max_version: version.optional(),
  status: z.enum(['confirmed', 'proposed', 'rejected', 'archived', 'superseded',
    'conflict', 'stale', 'expired', 'latest', 'history']).optional(),
  mode: z.enum(['fulltext', 'semantic', 'hybrid']).optional(), provider_id: id.optional(),
  limit: z.int().min(1).max(50).optional(), offset: z.int().min(0).max(100000).optional(),
});
export const history = z.strictObject({ before: z.coerce.number().pipe(version).optional() });

const record = z.strictObject({
  project_id: id, entry_id: id, version, head_version: version, confirmed_version: version.nullable(),
  author_id: id, client_id: id.nullable(), created_at: timestamp,
  title: z.string(), content: z.string(), scope, content_hash: hash,
  status: z.enum(['confirmed', 'proposed', 'rejected', 'superseded', 'archived']),
  sources: z.array(pin), sources_redacted: z.boolean(),
  conflict: z.string(), expires_at: timestamp.nullable(), expired: z.boolean(), stale: z.boolean(),
  decision: z.enum(['approved', 'rejected']).nullable(), reviewed_by: id.nullable(),
  reviewed_at: timestamp.nullable(), review_note: z.string().nullable(),
  archived_at: timestamp.nullable(), archived_by: id.nullable(),
  indexed: z.boolean(), score: z.number(),
});
const page = z.strictObject({ items: z.array(record), has_more: z.boolean() });
const result = z.strictObject({ entry_id: id, version, space_id: id, dimensions: z.int().positive() });
export type KnowledgeRecord = z.infer<typeof record>;
export type KnowledgeSource = z.infer<typeof source>;
export type Pin = z.infer<typeof pin>;
export type Search = z.infer<typeof search>;

export function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success || !validTaskJson(input)) throw new HttpError(400, 'invalid_knowledge', '请核对知识条目、版本和来源格式');
  return parsed.data;
}

export const root = '/projects/:projectId/knowledge';
const schema = (s: z.ZodType) => z.toJSONSchema(s, { target: 'openapi-3.0' });
const write = { 200: schema(record) };
const read = { 200: schema(page) };
export const knowledgeContracts: ContractMap = {
  [`POST ${root}`]: {
    summary: 'Propose knowledge. Edits require entry_id and the current head_version as expected_version.',
    body: schema(proposal), response: write,
  },
  [`POST ${root}/search`]: {
    summary: 'Search this project. Only current, confirmed, unexpired and undisputed knowledge by default.',
    description: 'fulltext is local. semantic and hybrid send the query to an authorized embedding provider. latest lists each entry head. history includes previous revisions.',
    body: schema(search), response: read,
  },
  [`GET ${root}/:entryId`]: {
    summary: 'Read up to 20 revisions with authorized evidence, newest first',
    querystring: schema(z.strictObject({ before: version.optional() })), response: read,
  },
  [`POST ${root}/:entryId/review`]: {
    summary: 'Approve or reject a proposal, or archive an entry as project manager',
    body: schema(review), response: write,
  },
  [`POST ${root}/:entryId/index`]: {
    summary: 'Send one approved revision to an authorized embedding provider for pgvector search',
    body: schema(indexing), response: { 200: schema(result) },
  },
};
