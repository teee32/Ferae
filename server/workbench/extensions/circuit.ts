import { z } from 'zod';
import { Fault } from '../environment.js';
import { sequence, tool, type Extension } from '../sdk.js';

const design = 'circuit.json';
const schema = z.strictObject({
  targetHz: z.number().min(1).max(1e8),
  capacitanceNF: z.number().min(0.001).max(1e6),
  resistanceOhm: z.number().min(0.001).max(1e12),
});
type Circuit = z.infer<typeof schema>;
function parse(data: Buffer) {
  try {
    return schema.parse(JSON.parse(data.toString()));
  } catch {
    throw new Fault('invalid_circuit');
  }
}
function tuned(targetHz: number, capacitanceNF: number) {
  const resistanceOhm = Number((1e9 / (2 * Math.PI * targetHz * capacitanceNF)).toPrecision(6));
  return schema.parse({ targetHz, capacitanceNF, resistanceOhm });
}
function output(c: Circuit) {
  return {
    validation: 'pending' as const,
    summary: `R = ${c.resistanceOhm} Ω · C = ${c.capacitanceNF} nF · 目标 ${c.targetHz} Hz`,
    files: [{ name: design, media: 'application/json', data: JSON.stringify(c, null, 2) + '\n' }],
  };
}

const create = tool({
  name: 'design_rc',
  description: '从带 Hz、kHz 或 MHz 的规格新建一阶 RC 低通，默认 10 nF',
  reads: [],
  writes: [design],
  schema: z.strictObject({}),
  async run({ goal }) {
    const hz = goal.match(/(?<![\d.e+-])(\d+(?:\.\d+)?)\s*(mhz|khz|hz|千赫兹?|赫兹?)/i);
    const c = goal.match(/(\d+(?:\.\d+)?)\s*(nf|pf|uf|µf|μf)/i);
    if (!hz || /高通|带通|high[ -]?pass/i.test(goal)) throw new Fault('lowpass_frequency_required');
    const frequency = Number(hz[1]) * (/^m/i.test(hz[2]) ? 1e6 : /^k|千/i.test(hz[2]) ? 1000 : 1);
    return output(
      tuned(frequency, c ? Number(c[1]) * (/^p/i.test(c[2]) ? 0.001 : /^n/i.test(c[2]) ? 1 : 1000) : 10),
    );
  },
});
const retune = tool({
  name: 'retune_rc',
  description: '保留已保存的目标频率与电容，仅重选电阻',
  reads: [design],
  writes: [design],
  schema: z.strictObject({}),
  async run({ read }) {
    const c = parse(read(design));
    return output(tuned(c.targetHz, c.capacitanceNF));
  },
});

const cutoff = -10 * Math.log10(2);
export function measure(rows: number[][]) {
  if (
    rows.length < 2 ||
    rows.some(
      ([hz, db, phase], i) =>
        !(hz > 0) ||
        ![hz, db, phase].every(Number.isFinite) ||
        (i > 0 && (hz <= rows[i - 1][0] || db > rows[i - 1][1])),
    )
  )
    throw new Fault('invalid_sweep');
  const i = rows.findIndex((r) => r[1] <= cutoff);
  if (i < 1) throw new Fault('no_crossing');
  const [a, x] = rows[i - 1],
    [b, y] = rows[i];
  return a * Math.pow(b / a, (cutoff - x) / (y - x));
}
export function parseSweep(bytes: Uint8Array, targetHz: number) {
  const lines = Buffer.from(bytes).toString().trim().split(/\r?\n/);
  // wrdata prints one frequency + two real columns. Reject partial output,
  // even if the remaining points happen to bracket a plausible cutoff.
  if (lines.length !== 401) throw new Fault('incomplete_sweep');
  return lines.map((line, i) => {
    const columns = line.trim().split(/\s+/).map(Number);
    const [hz, db, rad] = columns;
    const expected = targetHz * 10 ** (i / 100 - 2);
    if (columns.length !== 3 || !columns.every(Number.isFinite) || Math.abs(hz / expected - 1) > 1e-5)
      throw new Fault('invalid_sweep');
    return [hz, db, (rad * 180) / Math.PI];
  });
}
function plot(rows: number[][], measuredHz: number) {
  const min = Math.log10(rows[0][0]),
    span = Math.log10(rows.at(-1)![0]) - min;
  const x = (hz: number) => 70 + (640 * (Math.log10(hz) - min)) / span;
  const range = Math.max(40, Math.ceil(-rows.at(-1)![1] / 10) * 10);
  const y = (db: number) => 35 - (210 * db) / range;
  const phase = (deg: number) => 315 - (100 * deg) / 90;
  const line = (i: number, project: (n: number) => number) =>
    rows.map((row) => [x(row[0]).toFixed(2), project(row[i]).toFixed(2)].join(',')).join(' ');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 780 470" font-family="monospace" font-size="14" fill="#29444a">
  <rect width="780" height="470" fill="#fff"/>
  <text x="15" y="20">Gain (dB)</text><text x="15" y="300">Phase (°)</text>
  ${[0, 1, 2, 3, 4].map((i) => `<path stroke="#dce4e6" d="M${70 + i * 160} 35v380"/><text x="${70 + i * 160}" y="441" text-anchor="middle">${Number((10 ** (min + (span * i) / 4)).toPrecision(4))}</text>`).join('')}
  ${[35, 140, 245, 315, 365, 415].map((h, i) => `<path stroke="#dce4e6" d="M70 ${h}h640"/><text x="14" y="${h + 5}">${[0, -range / 2, -range, 0, -45, -90][i]}</text>`).join('')}
  <text x="390" y="466" text-anchor="middle">Frequency (Hz)</text>
  <text x="710" y="20" text-anchor="end" fill="#944e28">fc = ${Number(measuredHz.toPrecision(6))} Hz at -3.0103 dB</text>
  <path d="M70 ${y(cutoff)}h640 M${x(measuredHz)} 35v380" stroke="#bc683b" stroke-dasharray="6 6"/>
  <polyline points="${line(1, y)}" stroke="#007969" fill="none" stroke-width="3"/>
  <polyline points="${line(2, phase)}" stroke="#3263ad" fill="none" stroke-width="3"/>
  <circle cx="${x(measuredHz)}" cy="${y(cutoff)}" r="5" fill="#bc683b" stroke="white"/></svg>`;
}
const sweep = tool({
  name: 'simulate_rc',
  description: '执行 ngspice AC 扫频，测量半功率点并核对 1% 容差',
  reads: [design],
  writes: ['filter.cir', 'sweep.csv', 'bode.svg', 'verification.json'],
  requires: ['ngspice'],
  schema: z.strictObject({}),
  async run(ctx) {
    const { targetHz, capacitanceNF, resistanceOhm } = parse(ctx.read(design));
    const netlist = `First order RC low pass
Vin in 0 DC 0 AC 1
R1 in out ${resistanceOhm}
C1 out 0 ${capacitanceNF}n
.control
set wr_singlescale
ac dec 100 ${targetHz / 100} ${targetHz * 100}
wrdata sweep.txt db(v(out)) cph(v(out))
quit
.endc
.end
`;
    const files = await ctx.execute({
      program: 'ngspice',
      args: ['-n', '-b', 'filter.cir'],
      inputs: { 'filter.cir': Buffer.from(netlist) },
      outputs: ['sweep.txt'],
    });
    const rows = parseSweep(files['sweep.txt'], targetHz);
    const measuredHz = measure(rows);
    const errorPercent = Math.abs(measuredHz / targetHz - 1) * 100;
    const report = {
      targetHz,
      measuredHz,
      errorPercent,
      thresholdDB: cutoff,
      samples: rows.length,
      tolerancePercent: 1,
    };
    return {
      validation: errorPercent <= 1 ? 'passed' : 'failed',
      summary: `实测 ${measuredHz.toFixed(3)} Hz · 偏差 ${errorPercent.toFixed(4)}%`,
      files: [
        { name: 'filter.cir', media: 'text/plain', data: netlist },
        {
          name: 'sweep.csv',
          media: 'text/csv',
          data: 'Hz,gain_dB,phase_deg\n' + rows.map((row) => row.join(',')).join('\n') + '\n',
        },
        { name: 'bode.svg', media: 'image/svg+xml', data: plot(rows, measuredHz) },
        {
          name: 'verification.json',
          media: 'application/json',
          data: JSON.stringify(report, null, 2) + '\n',
        },
      ],
    };
  },
});
export const circuit: Extension = {
  id: 'circuits',
  version: '2',
  formats: {
    'circuit.json': 'application/json',
    'filter.cir': 'text/plain',
    'sweep.csv': 'text/csv',
    'bode.svg': 'image/svg+xml',
    'verification.json': 'application/json',
  },
  tools: [create, retune, sweep],
  validators: {
    [design]: (data, media) => {
      if (media !== 'application/json') throw new Fault('invalid_media');
      parse(data);
    },
  },
  templates: [
    sequence('design', '设计一个截止频率约 1 kHz 的低通滤波器', create.name),
    sequence('simulate', '只仿真已保存的电路', sweep.name),
    sequence('retune', '我换了电容，重新选电阻并仿真', retune.name, sweep.name),
  ],
};
