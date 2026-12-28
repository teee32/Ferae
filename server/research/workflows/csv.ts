import { readFile } from 'node:fs/promises';
import { parse } from 'csv-parse/sync';
import { HttpError } from '../../errors.js';
import { getRevision } from '../parsers.js';
import { digest } from '../text.js';
import type { FilePin } from './files.js';

export interface Table { kind: 'table'; columns: string[]; rows: string[][] }
const invalid = (message: string) => new HttpError(422, 'invalid_csv', message);
const maxBytes = 512 * 1024;

export function parseCsv(bytes: Buffer): Table {
  if (bytes.length > maxBytes) throw invalid('请选择不超过 512 KiB 的 CSV');
  let records: string[][];
  try {
    records = parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes), {
      bom: true, skip_empty_lines: true, trim: true, max_record_size: 32768, to: 5002,
    });
  } catch {
    throw invalid('无法解析 CSV，请检查 UTF-8 编码、引号和每行列数');
  }
  const [columns, ...rows] = records;
  if (!columns || !rows.length || columns.length > 64 || rows.length > 5000 || rows.length * columns.length > 50000) {
    throw invalid('需要表头和数据行，最多 64 列、5000 行、5 万个单元格');
  }
  if (new Set(columns).size !== columns.length || columns.some(c => !c.trim() || c.length > 200)) {
    throw invalid('列名不能为空、重复或超过 200 个字符');
  }
  if (records.some(row => row.some(v => /[\p{Cc}]/u.test(v.replace(/[\t\r\n]/g, ''))))) throw invalid('CSV 含无效控制字符');
  return { kind: 'table', columns, rows };
}

export async function readCsv(pin: FilePin, signal: AbortSignal) {
  const revision = await getRevision(pin.document_id, pin.revision_id);
  if (revision.mime !== 'text/csv' || Number(revision.byte_size) > maxBytes) throw invalid('请选择不超过 512 KiB 的 CSV');
  const bytes = await readFile(revision.storage_path, { signal }).catch(() => {
    throw new HttpError(409, 'file_unavailable', '无法读取指定版本的 CSV，请检查原件');
  });
  if (digest(bytes) !== pin.hash) throw new HttpError(409, 'source_changed', 'CSV 原件与固定版本不一致');
  return parseCsv(bytes);
}

export function selectColumns(table: Table, x: string, y: string): Table {
  if (x === y) throw invalid('请选择两个不同的列名');
  const indices = [x, y].map(name => {
    const i = table.columns.indexOf(name);
    if (i < 0) throw new HttpError(422, 'missing_column', '找不到列「' + name + '」，请核对 CSV 表头');
    return i;
  });
  return { kind: 'table', columns: [x, y], rows: table.rows.map(row => indices.map(i => row[i])) };
}

function escape(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function numericTicks(points: { x: string }[], cx: (i: number) => string) {
  // Numeric series keep both ends. Rounding the display value avoids
  // turning 202.49999999999997 into 202.49 or omitting the exponent.
  // The point titles and the underlying CSV retain the original values.
  if (points.length < 2 || !points.every(({ x }) => x.length <= 32 &&
    /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/iu.test(x))) return;
  const intervals = Math.min(4, points.length - 1);
  return Array.from({ length: intervals + 1 }, (_, tick) => {
    const index = Math.round(tick * (points.length - 1) / intervals);
    const { x } = points[index];
    const value = Number(x);
    // Avoid rounding integer IDs or showing an underflowed value as zero.
    const literal = /^-?\d+$/u.test(x) || !Number.isFinite(value) || (value === 0 && /[1-9]/u.test(x.split(/e/iu)[0]));
    const rounded = literal ? x : String(Number(value.toPrecision(7)));
    const label = rounded.length <= 11 ? rounded : literal ? x.slice(0, 9) + '…' : value.toExponential(6);
    const anchor = tick === intervals ? ' text-anchor="end"' : '';
    return '<text x="' + cx(index) + '"' + anchor + ' y="296">' + label + '</text>';
  });
}

// A self-contained image survives provider removal. No external references,
// script, raw markup or user-supplied attributes are embedded.
// 'legacy' is only for verifying charts already sealed by previous builds.
export function plot(table: Table, style: string, limit: number, ticks: 'auto' | 'legacy' = 'auto') {
  if (table.columns.length !== 2) throw invalid('绘图需要恰好两列，第一列为横轴，第二列为数值');
  const points = table.rows.slice(0, limit).map(([x, raw], index) => {
    const y = Number(raw);
    if (!raw.trim() || !Number.isFinite(y) || Math.abs(y) > 1e100) {
      throw new HttpError(422, 'invalid_number', '第 ' + (index + 1) + ' 行「' + table.columns[1] + '」不是有效数值');
    }
    return { x, y };
  });
  const values = points.map(p => p.y);
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values);
  const range = high - low || 1;
  const cy = (value: number) => Math.round(40 + (high - value) / range * 230);
  const width = 560 / points.length;
  const cx = (i: number) => (110 + width * (i + 0.5)).toFixed(2);
  const axis = ticks === 'auto' && style === 'line' ? numericTicks(points, cx) : undefined;
  const title = escape(table.columns[1] + ' / ' + table.columns[0]);
  const marks = style === 'line'
    ? '<polyline fill="none" stroke="currentColor" stroke-width="2.5" points="' +
      points.map((p, i) => cx(i) + ',' + cy(p.y)).join(' ') + '"/>' : '';
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 700 330" role="img">',
    '<title>' + title + '</title><rect width="700" height="330" fill="white"/>',
    '<g font-family="sans-serif" font-size="13" text-anchor="middle">',
    '<text x="350" y="22" font-size="16">' + escape(Array.from(table.columns.join(' → ')).slice(0, 34).join('')) + '</text>',
    ...Array.from({ length: 5 }, (_, i) => {
      const n = high - range * (i / 4);
      return '<path stroke="lightgray" d="M110 ' + cy(n) + 'h560"/><text text-anchor="end" x="102" y="' +
        (cy(n) + 4) + '">' + Number(n.toPrecision(4)) + '</text>';
    }),
    '<g color="teal" fill="currentColor">', marks,
    ...points.map((p, i) => {
      const tag = style === 'line'
        ? '<circle cx="' + cx(i) + '" cy="' + cy(p.y) + '" r="' + (points.length > 100 ? 1 : 3) + '">'
        : '<rect x="' + (Number(cx(i)) - width * .35) + '" y="' + Math.min(cy(p.y), cy(0)) +
          '" width="' + width * .7 + '" height="' + Math.abs(cy(p.y) - cy(0)) + '">';
      return tag + '<title>' + escape(p.x) + ' · ' + p.y + '</title>' + (style === 'line' ? '</circle>' : '</rect>');
    }), '</g>',
    ...(axis ?? points.map((p, i) => i % Math.ceil(points.length / 6) ? '' :
      '<text x="' + cx(i) + '" y="296">' + escape(Array.from(p.x).slice(0, 6).join('')) + '</text>')),
    '</g></svg>',
  ].join('');
  return { kind: 'chart' as const, columns: table.columns, style, points, svg, truncated: table.rows.length > limit };
}
