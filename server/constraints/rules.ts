import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/);
const field = z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,63}(\.[A-Za-z_][A-Za-z0-9_-]{0,63}){0,7}$/);
const name = z.string().trim().min(1).max(160);
const units = {
  mg: ['mass', 1],
  g: ['mass', 1_000],
  kg: ['mass', 1_000_000],
  um: ['length', 1],
  mm: ['length', 1_000],
  cm: ['length', 10_000],
  m: ['length', 1_000_000],
  N: ['force', 1],
  kN: ['force', 1_000],
  Pa: ['pressure', 1],
  kPa: ['pressure', 1_000],
  MPa: ['pressure', 1_000_000],
  GPa: ['pressure', 1_000_000_000],
  s: ['time', 1_000],
  ms: ['time', 1],
  '1': ['scalar', 1],
} as const;
const unit = z.enum(Object.keys(units) as [keyof typeof units, ...(keyof typeof units)[]]);
const measured = z.strictObject({ value: z.number().finite(), unit });
export type Measurement = z.infer<typeof measured>;

// Compare the exact decimal spellings. No float epsilon should turn a small
// overrun into a pass. Dimension errors (e.g. a force vs a mass) stay unknown.
function decimal(value: number) {
  const [mantissa, exponent = '0'] = value.toString().split('e');
  const decimals = mantissa.split('.')[1]?.length ?? 0;
  return {
    coefficient: BigInt(mantissa.replace('.', '')),
    exponent: Number(exponent) - decimals,
  };
}
/** For trusted validators calculating quantities such as density × volume.
 * Keep the full decimal product for policy comparisons, even when the
 * numeric value a report can display is rounded to the boundary. */
export class MeasuredProduct implements Measurement {
  readonly value: number;
  readonly #product: ReturnType<typeof decimal>;
  constructor(readonly unit: Measurement['unit'], factors: readonly number[]) {
    if (!factors.length || factors.length > 16 || !factors.every(Number.isFinite)) throw new RangeError('Invalid factors');
    this.#product = factors.map(decimal).reduce((a, b) => ({
      coefficient: a.coefficient * b.coefficient,
      exponent: a.exponent + b.exponent,
    }));
    this.value = Number(this.#product.coefficient + 'e' + this.#product.exponent);
    if (!Number.isFinite(this.value)) throw new RangeError('Measurement overflow');
    Object.freeze(this);
  }
  exact() {
    return { ...this.#product };
  }
}
function scaled(input: Measurement) {
  const { coefficient, exponent } = input instanceof MeasuredProduct ? input.exact() : decimal(input.value);
  return { coefficient: coefficient * BigInt(units[input.unit][1]), exponent };
}
export function compare(a: Measurement, b: Measurement): number | undefined {
  if (units[a.unit][0] !== units[b.unit][0]) return;
  const x = scaled(a),
    y = scaled(b),
    base = Math.min(x.exponent, y.exponent);
  const delta =
    x.coefficient * 10n ** BigInt(x.exponent - base) - y.coefficient * 10n ** BigInt(y.exponent - base);
  return delta === 0n ? 0 : delta > 0n ? 1 : -1;
}

const from = z.discriminatedUnion('source', [
  z.strictObject({ source: z.literal('input'), index: z.number().int().min(0).max(63) }),
  // Reading an asserted value from an unverified result is never sufficient.
  z.strictObject({ source: z.literal('result'), validator: identifier }),
]);
export const ruleSchema = z.strictObject({
  scope: z.strictObject({
    kind: identifier.optional(),
    tool: identifier.optional(),
    artifact_id: z.uuid().toLowerCase().optional(),
    actor: z.enum(['any', 'automation', 'human']).default('any'),
  }),
  check: z.discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('quantity'),
      from,
      field,
      comparison: z.enum(['min', 'max', 'equal']),
      limit: measured,
    }),
    z.strictObject({ type: z.literal('enum'), from, field, values: z.array(name).min(1).max(64) }),
    z.strictObject({ type: z.literal('required'), from, field }),
    z.strictObject({ type: z.literal('forbid'), operation: z.enum(['execute', 'publish', 'edit']) }),
    z.strictObject({ type: z.literal('protect'), field: field.optional() }),
    z.strictObject({ type: z.literal('input_version'), version_id: z.uuid().toLowerCase() }),
    z.strictObject({ type: z.literal('environment'), values: z.array(identifier).min(1).max(32) }),
    z.strictObject({ type: z.literal('approval'), mode: z.enum(['each', 'budget']) }),
    z.strictObject({ type: z.literal('validate'), validator: identifier }),
  ]),
});
export type Rule = z.infer<typeof ruleSchema>;
export type Verdict = 'pass' | 'violation' | 'unverified' | 'deferred';
export type Evidence = {
  /** File content, independently re-read in the transaction. */
  input: (index: number) => unknown;
  verified: (validator: string) => Record<string, unknown> | undefined;
  previous: unknown;
  output: unknown;
};
export interface Action {
  kind: string;
  artifact_id: string | null;
  input_version_ids: string[];
  environment?: string;
  tool?: string;
  automated: boolean;
  publishing: boolean;
}
export function applies(scope: Rule['scope'], action: Action) {
  return (
    (!scope.kind || scope.kind === action.kind) &&
    (!scope.tool || scope.tool === action.tool) &&
    // Stored JSON revisions can predate UUID normalization. Match PostgreSQL's
    // UUID semantics on both sides without rewriting any historical rule.
    (!scope.artifact_id || scope.artifact_id.toLowerCase() === action.artifact_id?.toLowerCase()) &&
    (scope.actor === 'any' || action.automated === (scope.actor === 'automation'))
  );
}
function get(data: unknown, field: string) {
  for (const key of field.split('.')) {
    // Paths traverse JSON objects. An array's own length is not a field in the file.
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Object.hasOwn(data, key)) return;
    data = (data as Record<string, unknown>)[key];
  }
  return data;
}

export function evaluate(check: Rule['check'], action: Action, evidence: Evidence): Verdict {
  const verdict = (passed: boolean) => (passed ? 'pass' : 'violation');
  switch (check.type) {
    case 'forbid':
      if (check.operation === 'execute') return verdict(!action.tool);
      if (check.operation === 'edit') return verdict(!action.artifact_id);
      return 'violation';
    case 'input_version':
      return verdict(action.input_version_ids.some((id) => id.toLowerCase() === check.version_id.toLowerCase()));
    case 'environment':
      return action.environment ? verdict(check.values.includes(action.environment)) : 'unverified';
    // Authorization is checked transactionally with the approval and budget.
    case 'approval':
      return 'pass';
    case 'protect': {
      if (!action.artifact_id) return 'pass';
      if (!check.field) return 'violation';
      if (!action.publishing) return 'deferred';
      const old = get(evidence.previous, check.field),
        next = get(evidence.output, check.field);
      if (old === undefined || next === undefined) return 'unverified';
      return verdict(isDeepStrictEqual(old, next));
    }
    case 'validate':
      if (!action.publishing) return 'deferred';
      return evidence.verified(check.validator) ? 'pass' : 'unverified';
  }
  if (check.from.source === 'result' && !action.publishing) return 'deferred';
  const data =
    check.from.source === 'result' ? evidence.verified(check.from.validator) : evidence.input(check.from.index);
  const value = get(data, check.field);
  if (value == null || (typeof value === 'string' && !value.trim())) return 'unverified';
  if (check.type === 'required') return 'pass';
  if (check.type === 'enum')
    return typeof value === 'string' ? verdict(check.values.includes(value)) : 'unverified';
  const parsed = measured.safeParse(value);
  if (!parsed.success) return 'unverified';
  const order = compare(value instanceof MeasuredProduct ? value : parsed.data, check.limit);
  if (order === undefined) return 'unverified';
  return verdict(check.comparison === 'max' ? order <= 0 : check.comparison === 'min' ? order >= 0 : order === 0);
}
