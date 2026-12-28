// File interchange with Workbench's circuit.json. No host objects or IDs cross
// this boundary. The model assumes an ideal voltage source and no output load.
export interface Circuit {
  targetHz: number;
  capacitanceNF: number;
  resistanceOhm: number;
}
export const ranges = {
  targetHz: [1, 1e8], capacitanceNF: [0.001, 1e6], resistanceOhm: [0.001, 1e12],
} as const;
export const fields: (keyof Circuit)[] = ['targetHz', 'capacitanceNF', 'resistanceOhm'];

function value(key: keyof Circuit, number: unknown) {
  const [min, max] = ranges[key];
  if (typeof number !== 'number' || !Number.isFinite(number) || number < min || number > max)
    throw new RangeError(key);
  return number;
}

export function readDesign(text: string): Circuit {
  if (text.length > 1024) throw new Error('invalid_circuit');
  const input = JSON.parse(text);
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== fields.length)
    throw new Error('invalid_circuit');
  const design = {
    targetHz: value('targetHz', input.targetHz),
    capacitanceNF: value('capacitanceNF', input.capacitanceNF),
    resistanceOhm: value('resistanceOhm', input.resistanceOhm),
  };
  // Refuse ambiguous JSON including repeated keys. These two producers share
  // the same stable order, indentation and trailing newline.
  if (designText(design) !== text) throw new Error('invalid_circuit');
  return design;
}

export const designText = (design: Circuit) => JSON.stringify(design, null, 2) + '\n';

export function fromFields(input: Record<string, string>) {
  function number(key: keyof Circuit) {
    const raw = input[key]?.trim() ?? '';
    if (raw.length > 32 || !/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw)) throw new RangeError(key);
    return value(key, Number(raw));
  }
  return { targetHz: number('targetHz'), capacitanceNF: number('capacitanceNF'), resistanceOhm: number('resistanceOhm') };
}

export function response({ targetHz, resistanceOhm, capacitanceNF }: Circuit) {
  const cutoff = 1e9 / (2 * Math.PI * resistanceOhm * capacitanceNF);
  const rows = Array.from({ length: 401 }, (_, i) => {
    const frequency = targetHz * 10 ** (i / 100 - 2);
    const ratio = frequency / cutoff;
    return [frequency, -10 * Math.log1p(ratio * ratio) / Math.LN10, -Math.atan(ratio) * 180 / Math.PI];
  });
  return {
    cutoff, rows, deviation: 100 * (cutoff / targetHz - 1),
    csv: 'Hz,gain_dB,phase_deg\n' + rows.map(row => row.join(',')).join('\n') + '\n',
  };
}
