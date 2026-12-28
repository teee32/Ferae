import { visit } from 'jsonc-parser';

// Convert a JSON decimal to its significant digits and decimal point position.
// In particular, 3e0 and 3.00 express the same measurement, but an overrun
// that disappears on conversion to a JS number is not admissible evidence.
function decimal(token: string) {
  const [mantissa, exponent = '0'] = token.toLowerCase().split('e');
  const digits = mantissa.replace('-', '').replace('.', '').replace(/^0+/, '');
  if (!digits) return '0';
  const power = Number(exponent) + digits.length - (mantissa.split('.')[1]?.length ?? 0);
  return digits.replace(/0+$/, '') + 'e' + power;
}

const invalid = () => {
  throw new Error('Ambiguous JSON evidence');
};

/** A file can be accepted as a draft even when it cannot prove a rule.
 * Parse strictly first. Inspect the original tokens before using the value:
 * JSON.parse alone overwrites duplicate keys and rounds large measurements. */
export function jsonEvidence(bytes: Uint8Array): unknown {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const data: unknown = JSON.parse(text);
    const keys: Set<string>[] = [];
    let depth = 0;
    function enter() {
      if (++depth > 128) invalid();
    }
    visit(text, {
      onError: invalid,
      onObjectBegin() {
        enter();
        keys.push(new Set());
      },
      onObjectProperty(key) {
        const object = keys[keys.length - 1];
        if (object.has(key)) invalid();
        object.add(key);
      },
      onObjectEnd() {
        keys.pop();
        depth--;
      },
      onArrayBegin: enter,
      onArrayEnd() {
        depth--;
      },
      onLiteralValue(value: unknown, offset, length) {
        if (typeof value !== 'number') return;
        if (length > 128 || !Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))
          invalid();
        const raw = text.slice(offset, offset + length);
        if (raw !== String(value) && decimal(raw) !== decimal(String(value))) invalid();
      },
    });
    return data;
  } catch {
    return undefined;
  }
}
