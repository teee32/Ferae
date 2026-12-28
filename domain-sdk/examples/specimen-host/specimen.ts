// A small, uniform, axially loaded specimen. Nominal stress only, no finite
// element solver or material certification. All units are explicit.
import { z } from 'zod';
import { compare, MeasuredProduct } from '../../../server/constraints/rules.js';
import { Fault } from '../../../server/workbench/environment.js';
import { single, tool, type Extension, type Harness } from '../../../server/workbench/sdk.js';

export interface Limits {
  revision: number;
  material: string;
  maxAppliedLoadN: number;
  maxStressMPa: number;
}

const section = z.strictObject({
  material: z.string().min(1).max(80),
  areaMm2: z.number().min(0.01).max(1e6),
});
const load = z.strictObject({ forceN: z.number().positive().max(1e6) });
const record = section.extend({
  forceN: load.shape.forceN,
  inputVersion: z.uuid(),
  limitsRevision: z.int().positive(),
  stressMPa: z.number().positive(),
});
type Measurement = z.infer<typeof record>;

// Limit both absolute error (MPa) and relative error for small stresses.
// These tolerances control reporting precision, never the design limit.
function precise(forceN: number, areaMm2: number, stressMPa: number) {
  const expected = forceN / areaMm2;
  return stressMPa > 0 && Math.abs(expected - stressMPa) <= 1e-6 * Math.min(1, expected);
}

function report(m: Measurement) {
  return [
    '# 名义轴向应力', '',
    '试样版本 ' + m.inputVersion + '，约束修订 ' + m.limitsRevision,
    '截面 ' + m.areaMm2 + ' mm²，施加载荷 ' + m.forceN + ' N',
    '应力 ' + m.stressMPa + ' MPa', '',
    '均匀轴向受力的解析计算。未考虑应力集中、屈曲或疲劳。', '',
  ].join('\n');
}

// Never interpolate user data into the script, paths or argv.
const python = `import json
from decimal import Decimal
with open('case.json') as f:
    case = json.load(f, parse_float=Decimal, parse_int=Decimal)
stress = case['forceN'] / case['areaMm2']
places = int(case['digits'])
if places == 8:
    # Keep at least eight significant digits even below 0.1 MPa.
    places = max(places, 7 - stress.adjusted())
print(round(stress, places))`;

export function specimenLab(current: (workspace: string) => Limits | undefined) {
  const solve = tool({
    name: 'axial_stress',
    description: 'Compute nominal axial stress from specimen.json and applied force in newtons.',
    schema: load.extend({ digits: z.union([z.literal(2), z.literal(8)]).default(8) }),
    reads: ['specimen.json'],
    writes: ['stress.json', 'report.md'],
    requires: ['python'],
    async run(ctx, { forceN, digits }) {
      const active = ctx.scope && current(ctx.scope.workspace);
      if (!active) throw new Fault('limits_required', 403);
      const limits = { ...active };
      const source = section.parse(JSON.parse(ctx.read('specimen.json').toString()));
      if (source.material !== limits.material || forceN > limits.maxAppliedLoadN)
        throw new Fault('input_constraint', 409);
      const result = await ctx.execute({
        program: 'python',
        args: ['-I', '-S', '-c', python],
        inputs: { 'case.json': Buffer.from(JSON.stringify({ forceN, areaMm2: source.areaMm2, digits })) },
        outputs: [],
      });
      const stressMPa = z.number().parse(JSON.parse(Buffer.from(result.stdout).toString()));
      if (!precise(forceN, source.areaMm2, stressMPa)) {
        // No files on an insufficiently precise trial. No implicit retries of
        // a lost execution receipt or an operation with unknown side effects.
        return { summary: 'insufficient_precision', validation: 'failed', files: [] };
      }
      const data: Measurement = {
        ...source, forceN, stressMPa, inputVersion: ctx.inputs[0].id, limitsRevision: limits.revision,
      };
      return {
        summary: stressMPa + ' MPa',
        validation: 'passed',
        files: [
          { name: 'stress.json', media: 'application/json', data: JSON.stringify(data) },
          { name: 'report.md', media: 'text/markdown', data: report(data) },
        ],
      };
    },
  });
  const extension: Extension = {
    id: 'specimens',
    version: '2',
    formats: { 'specimen.json': 'application/json', 'stress.json': 'application/json', 'report.md': 'text/markdown' },
    tools: [solve],
    templates: [single(solve), {
      name: 'measure',
      example: '分析试样',
      tools: [solve.name],
      parameters: load,
      decide({ steps, parameters }) {
        const last = steps.at(-1);
        if (!last) return { tool: solve.name, args: { ...parameters, digits: 2 } };
        if (last.validation === 'failed') {
          if (steps.length === 1 && last.summary === 'insufficient_precision')
            return { tool: solve.name, args: { ...parameters, digits: 8 } };
          throw new Fault('numerical_check_failed');
        }
        return { done: last.summary };
      },
    }],
  };
  const harness: Harness = {
    version: 'lab-2',
    allowTool(state, name, args) {
      if (name !== solve.name) return name === 'read_text' || name === 'check_javascript';
      const limits = current(state.workspace);
      const { forceN } = load.passthrough().parse(args);
      return !!limits && forceN <= limits.maxAppliedLoadN;
    },
    validate(state, name, result) {
      if (name !== solve.name) return true;
      if (result.validation === 'failed') return result.files.length === 0;
      const limits = current(state.workspace);
      const data = record.parse(JSON.parse(String(result.files[0].data)));
      if (!limits || limits.revision !== data.limitsRevision || limits.material !== data.material) return false;
      // MPa × mm² = N. Compare the original decimal load without dividing
      // in binary or substituting the rounded stress printed in the report.
      const bound = new MeasuredProduct('N', [limits.maxStressMPa, data.areaMm2]);
      return data.forceN <= limits.maxAppliedLoadN &&
        (compare({ unit: 'N', value: data.forceN }, bound) ?? 1) <= 0 &&
        precise(data.forceN, data.areaMm2, data.stressMPa) &&
        state.inputs.some((file) => file.name === 'specimen.json' && file.id === data.inputVersion) &&
        result.files[1].data === report(data);
    },
  };
  return { extension, harness };
}
