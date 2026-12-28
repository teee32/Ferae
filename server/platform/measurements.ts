import { HttpError } from '../errors.js';

const decimal = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

export function numericCell(value: string): number | undefined {
  if (!decimal.test(value)) return undefined;
  const n = Number(value);
  // A decimal that overflows or rounds a nonzero measurement to zero
  // must not silently disappear from the sample or change the count.
  if (!Number.isFinite(n) || (n === 0 && /[1-9]/.test(value.split(/e/i, 1)[0]))) {
    throw new HttpError(422, 'invalid_number', 'CSV 数值超出可表示范围');
  }
  return n;
}

/** Mean of a nonempty column of finite binary64 measurements.
 * Every binary64 is an integer multiple of 2^-1074. Add in those units
 * so cancellation and intermediate overflow cannot change the answer.
 * The CSV row limit (5,000) keeps the accumulator below 2,112 bits.
 */
export function meanOfColumn(values: number[]) {
  const view = new DataView(new ArrayBuffer(8));
  const hidden = 1n << 52n;
  let total = 0n;
  for (const value of values) {
    view.setFloat64(0, Math.abs(value));
    const bits = view.getBigUint64(0);
    const exponent = bits >> 52n;
    const fraction = bits & (hidden - 1n);
    const units = exponent ? (hidden + fraction) << (exponent - 1n) : fraction;
    total += value < 0 ? -units : units;
  }

  // Choose the final binary64 spacing, then round to nearest, ties to even.
  const size = BigInt(values.length);
  const magnitude = total < 0n ? -total : total;
  const shift = Math.max(0, (magnitude / size).toString(2).length - 53);
  const divisor = size << BigInt(shift);
  let mantissa = magnitude / divisor;
  const twiceRemainder = 2n * (magnitude % divisor);
  if (twiceRemainder > divisor || (twiceRemainder === divisor && (mantissa & 1n))) mantissa++;
  return Number(total < 0n ? -mantissa : mantissa) * 2 ** (shift - 1074);
}
