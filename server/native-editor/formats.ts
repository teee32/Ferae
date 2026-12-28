import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { HttpError } from '../errors.js';

export const maxBytes = 8 * 1024 * 1024;
export const fingerprint = (data: Buffer) => createHash('sha256').update(data).digest('hex');
export type Change = 'code' | 'text' | 'outputs' | 'metadata' | 'attachments' | 'structure' | 'serialization';

export interface SourceFormat {
  extensions: string[];
  validate(data: Buffer): void;
  changes(before: Buffer, after: Buffer): Change[];
}

function invalid(): never {
  throw new HttpError(422, 'INVALID_SOURCE', '源文件不完整或格式无效，请保存后再试');
}

function utf8(data: Buffer) {
  if (!data.length || data.includes(0)) invalid();
  try { return new TextDecoder('utf-8', { fatal: true }).decode(data); }
  catch { return invalid(); }
}

type Fields = Record<string, unknown>;
function object(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function lines(value: unknown) {
  return typeof value === 'string' || (Array.isArray(value) && value.every(line => typeof line === 'string'));
}
function count(value: unknown) {
  return value === null || (Number.isSafeInteger(value) && Number(value) >= 0);
}
function output(value: unknown) {
  if (!object(value)) return false;
  switch (value.output_type) {
    case 'stream': return (value.name === 'stdout' || value.name === 'stderr') && lines(value.text);
    case 'error': return typeof value.ename === 'string' && typeof value.evalue === 'string' && Array.isArray(value.traceback) && lines(value.traceback);
    case 'execute_result': return count(value.execution_count) && object(value.data) && object(value.metadata);
    case 'display_data': return object(value.data) && object(value.metadata);
    default: return false;
  }
}

// nbformat allows multiline strings as one string or a sequence of lines.
// Restrict normalization to known MIME fields so unknown JSON arrays stay intact.
function bundle(value: unknown) {
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([mime, data]) =>
    [mime, !/(?:\/|\+)json$/iu.test(mime) && Array.isArray(data) && lines(data) ? data.join('') : data]));
}

function display(value: Fields) {
  if (value.output_type === 'stream') return { ...value, text: Array.isArray(value.text) ? value.text.join('') : value.text };
  return value.data ? { ...value, data: bundle(value.data) } : value;
}

// Parse for inspection only. Never serialize this projection into a version.
function notebook(data: Buffer) {
  let book: unknown;
  try { book = JSON.parse(utf8(data)); } catch { return invalid(); }
  if (!object(book) || book.nbformat !== 4 || !Number.isSafeInteger(book.nbformat_minor)
    || Number(book.nbformat_minor) < 0 || !object(book.metadata) || !Array.isArray(book.cells)) invalid();
  const ids = new Set<string>();
  const cells = book.cells.map((cell: unknown, index) => {
    if (!object(cell) || !object(cell.metadata) || !lines(cell.source)
      || typeof cell.cell_type !== 'string' || !['code', 'markdown', 'raw'].includes(cell.cell_type)) invalid();
    if (cell.id !== undefined || Number(book.nbformat_minor) >= 5) {
      if (typeof cell.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(cell.id) || ids.has(cell.id)) invalid();
      ids.add(cell.id);
    }
    if (cell.attachments !== undefined && (!object(cell.attachments) || !Object.values(cell.attachments).every(object))) invalid();
    if (cell.cell_type === 'code' && (!count(cell.execution_count) || !Array.isArray(cell.outputs) || !cell.outputs.every(output))) invalid();
    const { id, cell_type, source, attachments, outputs, execution_count, metadata, ...extra } = cell;
    const { execution, ...other } = metadata as Fields;
    return { key: id ?? index, type: cell_type, source: Array.isArray(source) ? source.join('') : source,
      attachments: object(attachments) ? Object.fromEntries(Object.entries(attachments).map(([key, value]) => [key, bundle(value)])) : attachments,
      outputs: [Array.isArray(outputs) ? outputs.map(display) : outputs, execution_count, execution], metadata: [other, extra] };
  });
  const metadata = { ...book }; delete metadata.cells;
  return {
    structure: cells.map(c => [c.key, c.type]),
    code: cells.filter(c => c.type === 'code').map(c => [c.key, c.source]),
    text: cells.filter(c => c.type !== 'code').map(c => [c.key, c.source]),
    outputs: cells.filter(c => c.type === 'code').map(c => c.outputs),
    attachments: cells.filter(c => c.attachments !== undefined).map(c => [c.key, c.attachments]),
    metadata: [metadata, cells.map(c => c.metadata)],
  };
}

export const formats: Record<string, SourceFormat> = {
  markdown: { extensions: ['md', 'markdown'], validate: utf8, changes: () => ['text'] },
  notebook: {
    extensions: ['ipynb'], validate: notebook,
    changes(before, after) {
      const a = notebook(before), b = notebook(after);
      const changed = (Object.keys(a) as (keyof typeof a)[]).filter(k => !isDeepStrictEqual(a[k], b[k]));
      return changed.length ? changed : ['serialization'];
    },
  },
};

export function formatOf(name: string) {
  const extension = name.split('.').at(-1)?.toLowerCase();
  const format = Object.values(formats).find(f => f.extensions.includes(extension ?? ''));
  if (!format || !name.includes('.') || /^[.~#]/u.test(name) || /[\\/\p{Cc}~#]|(?:^|[._-])(?:bak|backup|tmp|temp|autosave|swp|checkpoint)\./iu.test(name)) {
    throw new HttpError(400, 'INVALID_FILENAME', '请选择原始 .md、.markdown 或 .ipynb 文件，不能使用备份或临时文件');
  }
  return format;
}
