// Same byte-exact CSVs for the upload-only and concurrent-reading experiments.
import assert from 'node:assert/strict';
export const chunkBytes = 8 * 1024 ** 2;
export const assemblySizes = Object.freeze([chunkBytes - 1, chunkBytes, chunkBytes + 1, chunkBytes * 2, chunkBytes * 4]);
const header = 'sensor,temperature,region,status\r\n';
const rows = Array.from({ length: 100 }, (_, i) => 'sensor_' + String(i).padStart(2, '0') +
  ',' + (273.15 + i / 4).toFixed(2) + ',surface,steady_operation_natural_convection\r\n');
const rowBytes = rows[0].length;
assert.ok(rows.every(row => row.length === rowBytes));
const pattern = Buffer.from(rows.join(''), 'ascii');
const last = 'sensor_end,293.15,surface,complete';

export function assemblyCsv(bytes) {
  assert.ok(assemblySizes.includes(bytes));
  const body = Math.floor((bytes - header.length - last.length - 2) / rowBytes) * rowBytes;
  const end = header.length + body;
  const data = Buffer.alloc(bytes);
  data.write(header, 0, 'ascii');
  data.fill(pattern, header.length, end);
  data.write(last.padEnd(bytes - end - 2, '_') + '\r\n', end, 'ascii');
  assert.equal(data.at(-1), 10);
  return data;
}
