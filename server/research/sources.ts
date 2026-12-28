import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { HttpError } from '../errors.js';
import { ArchiveLimitError, listArchive, readArchiveEntry } from './archive.js';
import { splitText } from './text.js';
import type { ParsedBlock } from './types.js';

export const MAX_SOURCE_BYTES = 50 * 1024 * 1024;
const TEXT_EXTENSIONS = new Set(['.tex', '.bib', '.sty', '.cls', '.txt', '.md', '.markdown', '.csv', '.json']);

/** Reject paths that could escape an archive or a compiler workspace. */
export function safeArchivePath(value: string): string {
  if (!value || value.includes('\\') || value.includes('\0') || value.startsWith('/') || /^[A-Za-z]:/u.test(value)) {
    throw new HttpError(400, 'invalid_archive_path', '压缩包包含不安全的路径');
  }
  const parts = value.split('/');
  if (parts.some((part) => part === '..')) throw new HttpError(400, 'invalid_archive_path', '压缩包不能引用上级目录');
  return path.posix.normalize(value);
}

/**
 * Decode a bounded archive in memory; never extract user filenames onto disk.
 * Limits are checked against the declared sizes first, and each entry is then
 * inflated with that declaration as a hard output cap.
 */
export function readArchive(data: Uint8Array, maximum = MAX_SOURCE_BYTES): Record<string, Uint8Array> {
  const tooLarge = (): HttpError => new HttpError(413, 'archive_too_large', '压缩包展开后超过限制');
  const files: [string, Uint8Array][] = [];
  try {
    const entries = listArchive(data, 10000);
    let total = 0;
    for (const entry of entries) {
      safeArchivePath(entry.name);
      total += entry.size;
      if (total > maximum || entry.size > maximum) throw tooLarge();
    }
    for (const entry of entries) {
      if (!entry.name.endsWith('/')) files.push([safeArchivePath(entry.name), readArchiveEntry(data, entry)]);
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error instanceof ArchiveLimitError) throw tooLarge();
    throw new HttpError(422, 'invalid_archive', '无法读取 ZIP/EPUB 文件');
  }
  return Object.fromEntries(files);
}

/** Read a source project, accepting either one TeX file or a ZIP archive. */
export function sourceFiles(data: Uint8Array, filename: string): Record<string, Uint8Array> {
  if (filename.toLowerCase().endsWith('.zip')) return readArchive(data);
  return { [path.basename(filename)]: data };
}

/** Determine whether a source entry is safe to show in the text editor. */
export function isTextSource(filename: string): boolean {
  return TEXT_EXTENSIONS.has(path.extname(filename).toLowerCase());
}

/** Return UTF-8 source text with an explicit error for invalid bytes. */
export function decodeSource(data: Uint8Array): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(data); }
  catch { throw new HttpError(422, 'source_encoding', '源码须使用 UTF-8 编码'); }
}

/** Encode an updated source project while preserving binary resources. */
export function updateSourceArchive(files: Record<string, Uint8Array>, filename: string, content: string): Uint8Array {
  const clean = safeArchivePath(filename);
  if (!isTextSource(clean)) throw new HttpError(400, 'binary_source', '只能编辑文本源码');
  if (!files[clean]) throw new HttpError(404, 'source_not_found', '找不到源码文件');
  if (Buffer.byteLength(content) > 2 * 1024 * 1024) throw new HttpError(413, 'source_too_large', '源码文件过大');
  return zipSync({ ...files, [clean]: strToU8(content) });
}

/** Preserve exact source character and line ranges for Markdown and TeX. */
export function parseSource(text: string, filename: string, format: 'markdown' | 'tex', parts = splitText(text)): ParsedBlock[] {
  let heading = filename;
  let startLine = 1;
  let scanned = 0;
  return parts.map((part) => {
    const headings = part.text.match(/^#{1,6}\s+(.+)$/gmu);
    if (headings?.length) heading = headings[headings.length - 1]?.replace(/^#+\s+/u, '') ?? heading;
    // Visit each preceding character once, including whitespace skipped by splitText.
    for (; scanned < part.start; scanned += 1) if (text[scanned] === '\n') startLine += 1;
    return {
      text: part.text,
      heading,
      locator: {
        type: format, path: filename, start: part.start, end: part.end,
        start_line: startLine, end_line: startLine + part.text.split('\n').length - 1,
        quote: part.text,
      },
    };
  });
}
