import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { registerResultValidator, type ValidationInput } from '../constraints/enforce.js';
import { jsonEvidence } from '../constraints/evidence.js';
import { compare, MeasuredProduct } from '../constraints/rules.js';
import { HttpError } from '../errors.js';
import { packageEnabled } from '../handoff/availability.js';
import { digest } from '../research/text.js';
import { parseCsv, plot, selectColumns } from '../research/workflows/csv.js';
import type { Dispatch, Executor } from '../runs/executor.js';
import type { Version } from '../runs/versions.js';

const dimension = z.number().min(1).max(20_000);
const model = z
  .strictObject({
    material: z.enum(['6061-T6', 'S235']),
    length_mm: dimension,
    width_mm: dimension,
    height_mm: dimension,
    payload: z.strictObject({ value: z.number().min(0.001).max(10000), unit: z.literal('kg') }),
  })
  .refine((m) => {
    if (m.height_mm < 1 || m.height_mm > 20_000) return false;
    const minimum = new MeasuredProduct('mm', [10, m.height_mm]);
    return (compare({ value: m.length_mm, unit: 'mm' }, minimum) ?? -1) >= 0;
  });
const result = z.strictObject({
  method: z.literal('Euler-Bernoulli FEM v1'),
  elements: z.literal(16),
  mass_kg: z.number().positive(),
  tip_mm: z.number().positive(),
  root_mpa: z.number().positive(),
  samples_mm: z.array(z.tuple([z.number(), z.number()])).length(17),
});
type Model = z.infer<typeof model>;
type Result = z.infer<typeof result>;
const invalid = () => new HttpError(422, 'invalid_output', '请检查梁的截面、载荷、长高比和输入版本');
const parse = <T>(bytes: Uint8Array, schema: z.ZodType<T>) => {
  try {
    return schema.parse(jsonEvidence(bytes));
  } catch {
    throw invalid();
  }
};

// Independent closed-form reference. The force comes from the selected applied
// mass. This is not a load rating or a code-compliance assessment.
function verify(m: Model, r: Result) {
  const length = m.length_mm / 1000,
    width = m.width_mm / 1000,
    height = m.height_mm / 1000;
  const [young, density] = m.material === '6061-T6' ? [68.9e9, 2700] : [210e9, 7850];
  const force = m.payload.value * 9.80665;
  const inertia = (width * height ** 3) / 12;
  const displacement = (x: number) => (1000 * force * x * x * (3 * length - x)) / (6 * young * inertia);
  const mass = new MeasuredProduct('kg', [m.length_mm, m.width_mm, m.height_mm, density, 1e-9]);
  const stress = (force * length * height) / (2 * inertia) / 1e6;
  const near = (left: number, right: number) => Math.abs(left - right) <= 1e-10 + 1e-7 * Math.abs(right);
  if (
    !near(r.mass_kg, mass.value) ||
    !near(r.tip_mm, displacement(length)) ||
    !near(r.root_mpa, stress) ||
    !r.samples_mm.every(
      ([x, d], i) => near(x, (m.length_mm * i) / r.elements) && near(d, displacement((length * i) / r.elements)),
    )
  ) {
    throw invalid();
  }
  // Check the envelope as well as internal consistency. Use conservative
  // measurements for limits, not the numerical comparison tolerance above.
  return {
    material: m.material,
    payload: m.payload,
    mass,
    tip: { value: displacement(length), unit: 'mm' },
    stress: { value: stress, unit: 'MPa' },
  };
}

export function parseBeamModel(bytes: Uint8Array) {
  if (bytes.length > 4096) throw invalid();
  return parse(bytes, model);
}

export function beamFacts({ inputs, output }: ValidationInput) {
  if (inputs.length !== 1 || inputs[0].length > 4096 || output.length > 16384) return;
  return verify(parseBeamModel(inputs[0]), parse(output, result));
}

async function solve(m: Model, signal: AbortSignal): Promise<Buffer> {
  const path = fileURLToPath(new URL('./beam.py', import.meta.url));
  return new Promise((resolve, reject) => {
    // No shell, host secrets, user code, path arguments or network imports.
    const child = execFile(
      'python3',
      ['-I', '-S', path],
      {
        env: { PATH: '/usr/bin:/bin' },
        signal,
        timeout: 5000,
        maxBuffer: 16384,
        encoding: 'buffer',
      },
      (error, stdout) => {
        if (signal.aborted) reject(signal.reason);
        else if (error) reject(new HttpError(409, 'tool_unavailable', '请检查 Python 3 执行环境'));
        else resolve(stdout);
      },
    );
    child.stdin?.on('error', () => reject(invalid()));
    child.stdin?.end(JSON.stringify(m));
  });
}
const csv = (r: Result) =>
  Buffer.from(['x_mm,deflection_mm', ...r.samples_mm.map(([x, d]) => x + ',' + d)].join('\n') + '\n');
async function read(req: Dispatch, v: Version, kind: string) {
  if (v.kind !== kind || v.byte_size > 64 * 1024) throw invalid();
  const parts = [];
  for await (const bytes of req.read(v.id)) parts.push(bytes);
  const bytes = Buffer.concat(parts);
  if (digest(bytes) !== v.sha256) throw invalid();
  return bytes;
}

function report(m: Model, r: Result, versions: Version[], legacyChart = false) {
  const sources = versions.map(
    (v) =>
      '- [' + v.kind + ' · ' + v.id + '](/api/v1/artifact-versions/' + v.id + '/content) · SHA-256 ' + v.sha256,
  );
  const ratio = r.tip_mm / m.length_mm;
  return Buffer.from(
    [
      '# 悬臂梁静力分析',
      '',
      '## 输入与假设',
      '',
      '矩形截面，梁长 ' +
        m.length_mm +
        ' mm，宽 ' +
        m.width_mm +
        ' mm，高 ' +
        m.height_mm +
        ' mm。材料 ' +
        m.material +
        '。',
      '自由端施加 ' +
        m.payload.value +
        ' kg 试验质量的重力（g = 9.80665 m/s²），根部固支。该工况不代表最低承载能力。',
      '',
      '## 有限元结果',
      '',
      '| 梁质量 (kg) | 端部挠度 (mm) | 根部弯曲应力 (MPa) |',
      '| ---: | ---: | ---: |',
      '| ' + r.mass_kg.toPrecision(7) + ' | ' + r.tip_mm.toPrecision(7) + ' | ' + r.root_mpa.toPrecision(7) + ' |',
      '',
      '采用 16 个 Euler–Bernoulli 梁单元，节点位移已与悬臂梁解析解逐点比较。表内数值保留 7 位有效数字。',
      ...(legacyChart ? ['历史挠度图的横坐标刻度可能被截短，节点位置请以位移 CSV 中的 x_mm 列为准。'] : []),
      '线弹性、小挠度模型，未考虑自重、剪切变形、局部应力和失稳。结果仅用于程序与假设核验，不能作为工程安全认证。',
      ...(ratio > 0.02 ? ['', '**注意**　挠度超过跨度的 2%，请检查小挠度假设。'] : []),
      '',
      '## 固定版本与原始数据',
      '',
      ...sources,
      '',
    ].join('\n'),
  );
}

export function beamExecutor(): Executor {
  return {
    tool: 'beam.solve',
    version: '1',
    environment: 'local',
    idempotent: true,
    enabled: () => packageEnabled('beam-analysis'),
    evidenceInputs: ({ kind }) => (kind === 'beam-result' ? [] : [1]),
    async lookup() {
      return { status: 'missing' };
    },
    async cancel() {},
    async submit(req) {
      const start = performance.now();
      const ids = req.input.input_version_ids;
      const output = req.input.kind;
      const count = output === 'beam-result' ? 1 : output === 'csv' ? 2 : output === 'markdown' ? 4 : 0;
      if (!count || ids.length !== count) throw invalid();
      const versions = await Promise.all(ids.map((id) => req.describe(id)));
      const raw = await read(req, versions[0], 'beam-model');
      const m = parseBeamModel(raw);
      let bytes: Buffer;
      if (output === 'beam-result') {
        await req.authorize?.();
        bytes = await solve(m, req.signal);
        verify(m, parse(bytes, result));
      } else {
        const resultBytes = await read(req, versions[1], 'beam-result');
        const r = parse(resultBytes, result);
        if (versions[1].input_version_ids.length !== 1 || versions[1].input_version_ids[0] !== ids[0])
          throw invalid();
        verify(m, r);
        bytes = csv(r);
        if (output === 'markdown') {
          const [, , table, chart] = versions;
          if (
            !bytes.equals(await read(req, table, 'csv')) ||
            table.input_version_ids.join() !== ids.slice(0, 2).join() ||
            chart.input_version_ids.join() !== table.id
          )
            throw invalid();
          const series = selectColumns(parseCsv(bytes), 'x_mm', 'deflection_mm');
          const image = await read(req, chart, 'svg');
          const legacy = !image.equals(Buffer.from(plot(series, 'line', 2000).svg));
          // Historical input pins are immutable. Only accept an exact replay
          // of the old renderer for a previously generated chart.
          if (legacy && (!chart.run_id || !image.equals(Buffer.from(plot(series, 'line', 2000, 'legacy').svg))))
            throw invalid();
          bytes = report(m, r, versions, legacy);
        }
      }
      return {
        status: 'succeeded',
        content: { sha256: digest(bytes), byte_size: bytes.length },
        bytes: (async function* () {
          yield bytes;
        })(),
        execution_ms: performance.now() - start,
        tool_calls: 1,
      };
    },
  };
}

export function installBeam() {
  registerResultValidator('beam-v1', beamFacts);
  return beamExecutor();
}
