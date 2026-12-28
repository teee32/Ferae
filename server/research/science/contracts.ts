import { z } from 'zod';
import { array, bool, choice, conversation, id, integer, list, nullable, obj, str, timestamp, version, type ContractMap } from '../../api-schema.js';
import { HttpError } from '../../errors.js';

// PostgreSQL jsonb cannot store NUL or unpaired UTF-16 surrogates.
const authorText = z.string().refine(value => !value.includes('\0') && !/[\ud800-\udfff]/u.test(value));
const prose = authorText.max(5000);
const uuid = z.uuid();
const question = authorText.max(1000);
const citation = z.strictObject({
  document_id: uuid, revision_id: uuid, source_block_id: uuid,
  quote: z.string().min(1), locator: z.record(z.string(), z.unknown()),
});
const source = citation.extend({
  title: z.string(), content_hash: z.string().min(1), source_fingerprint: z.string().min(1),
});
const plan = z.strictObject({
  data_sources: prose, variables: prose, controls: prose, steps: prose, metrics: prose,
  criteria: prose, risks: prose, limitations: prose, pending: prose, confirmed: z.boolean(),
});
const draft = z.strictObject({
  question, scope: prose, goal: prose,
  hypotheses: z.array(z.strictObject({ id: uuid, statement: prose, rationale: prose, counterexample: prose })).max(20),
  selected_id: uuid.nullable(),
  evidence: z.array(z.strictObject({
    id: uuid, hypothesis_id: uuid, stance: z.enum(['support', 'refute', 'pending']), note: prose, source: source.nullable(),
  })).max(80),
  plan,
  claims: z.array(z.strictObject({
    kind: z.enum(['fact', 'inference']), text: prose, evidence_ids: z.array(uuid).max(80),
  })).max(40),
  results: authorText.max(16000),
});
export const createSchema = z.union([z.strictObject({ question: question.min(1) }), z.strictObject({ draft })]);
export const verifySchema = z.strictObject({ sources: z.array(source.nullable()).max(80) });
export const pinSchema = z.strictObject({ citations: z.array(citation).min(1).max(32) });
export const updateSchema = z.strictObject({ version: z.int().positive(), draft });
export type Draft = z.infer<typeof draft>;
export type Source = z.infer<typeof source>;
export type Citation = z.infer<typeof citation>;

export function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) throw new HttpError(400, 'INVALID_SCIENCE_INPUT', '请检查研究记录的字段、长度和引用格式');
  return result.data;
}

export function newDraft(question: string): Draft {
  if (!question.trim()) throw new HttpError(400, 'QUESTION_REQUIRED', '请填写研究问题');
  return {
    question: question.trim(), scope: '', goal: '', hypotheses: [], selected_id: null, evidence: [],
    plan: { data_sources: '', variables: '', controls: '', steps: '', metrics: '', criteria: '',
      risks: '', limitations: '', pending: '', confirmed: false },
    claims: [], results: '',
  };
}

export function validateDraft(value: Draft): void {
  const ids = new Set(value.hypotheses.map(h => h.id));
  const evidence = new Map(value.evidence.map(row => [row.id, row]));
  if (ids.size !== value.hypotheses.length || (value.selected_id && !ids.has(value.selected_id))
    || evidence.size !== value.evidence.length || value.evidence.some(row => !ids.has(row.hypothesis_id))
    || value.claims.some(claim => new Set(claim.evidence_ids).size !== claim.evidence_ids.length ||
      claim.evidence_ids.some(id => !evidence.has(id) || evidence.get(id)?.stance === 'pending'))) {
    throw new HttpError(400, 'INVALID_SCIENCE_REFERENCE', '假设或证据编号重复、缺失，或主张引用了待核验的证据');
  }
  const p = value.plan;
  if (p.confirmed && (!value.question.trim() || !value.hypotheses.find(h => h.id === value.selected_id)?.statement.trim()
    || [p.data_sources, p.variables, p.controls, p.steps, p.metrics, p.criteria].some(field => !field.trim()))) {
    throw new HttpError(400, 'INCOMPLETE_PLAN', '请先填写问题、选定假设并补全实验计划的必填项');
  }
}

// Generate the descriptive contract from the same strict schemas used at runtime.
const schema = (value: z.ZodType) => z.toJSONSchema(value, { target: 'openapi-3.0' });
const study = obj({ id, project_id: id, version, updated_at: timestamp, draft: schema(draft) },
  ['id', 'project_id', 'version', 'updated_at', 'draft']);
const base = '/projects/:projectId/science';
export const scienceContracts: ContractMap = {
  [`GET ${base}`]: { summary: 'List my private research records in this project',
    response: { 200: list(obj({ id, version, updated_at: timestamp, question: str }, ['id', 'version', 'updated_at', 'question'])) } },
  [`POST ${base}`]: { summary: 'Start a private research record', body: schema(createSchema), response: { 201: study } },
  [`GET ${base}/questions`]: { summary: 'List my project question labels without answers or citations',
    response: { 200: list(obj({ id, question: str }, ['id', 'question'])) } },
  [`GET ${base}/questions/:id`]: { summary: 'Resolve my selected project answer after checking every known input',
    response: { 200: conversation } },
  [`GET ${base}/sources`]: { summary: 'Search original project evidence and pin current citations',
    querystring: obj({ q: str }, ['q']), response: { 200: obj({ items: array(schema(source)),
      retrieval: obj({ query_mode: choice('keywords', 'question'), index_version: nullable(str), degraded: bool,
        missing_revisions: integer, reason: nullable(str) }, ['query_mode', 'degraded', 'missing_revisions']) }, ['items', 'retrieval']) } },
  [`POST ${base}/sources`]: { summary: 'Recheck path or answer citations against project sources',
    body: schema(pinSchema), response: { 200: list(schema(source)) } },
  [`POST ${base}/sources/verify`]: { summary: 'Check unsaved evidence after returning to a draft',
    body: schema(verifySchema), response: { 200: list(bool) } },
  [`GET ${base}/:id`]: { summary: 'Read my research record with unavailable sources redacted', response: { 200: study } },
  [`PUT ${base}/:id`]: { summary: 'Save my draft after checking version and original evidence',
    body: schema(updateSchema), response: { 200: study } },
  [`GET ${base}/:id/export`]: { summary: 'Export a confirmed, revalidated research report as Markdown',
    querystring: obj({ version }, ['version']), response: { 200: obj({ markdown: str }, ['markdown']) } },
};
