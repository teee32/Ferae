import { splitSource } from '../processing/text.js';
import { selectedProcessor } from '../processing/context.js';
import { assertSourceFingerprint } from '../processing/source.js';
import { readFile } from 'node:fs/promises';
import { db } from '../db.js';
import { HttpError } from '../errors.js';
import { parsePdfFile, parsePublishedPdf } from './pdf-parser.js';
import { assertNativeInput } from './input-limits.js';
import { parseEpubFile } from '../processing/epub.js';
import { decodeSource, parseSource, sourceFiles } from './sources.js';
import type { ParsedBlock, Revision } from './types.js';

export { NATIVE_PARSER as PARSER_VERSION } from '../processing/config.js';

/** Load a revision only within its owning document. */
export async function getRevision(documentId: string, revisionId?: string): Promise<Revision> {
  const result = await db.query<Revision>(`SELECT r.*,d.format,d.current_revision_id FROM document_revisions r
    JOIN documents d ON d.id=r.document_id WHERE d.id=$1 AND r.id=COALESCE($2::uuid,d.current_revision_id)`, [documentId, revisionId ?? null]);
  const revision = result.rows[0];
  if (!revision) throw new HttpError(404, 'revision_not_found', '找不到文件版本');
  return revision;
}

/** Direct legacy parsing can inspect uncommitted input. A publisher must
 * verify the exact buffer it decodes against the immutable revision. */
export async function parseRevision(revision: Revision, signal?: AbortSignal, { forPublication = false } = {}): Promise<{ blocks: ParsedBlock[]; warnings: string[] }> {
  await assertNativeInput(revision.storage_path, revision.byte_size);
  let blocks: ParsedBlock[];
  if (revision.format === 'pdf' || revision.mime === 'application/pdf') {
    blocks = forPublication ? await parsePublishedPdf(revision.storage_path, revision.hash, signal) : await parsePdfFile(revision.storage_path, signal);
  }
  else if (revision.format === 'epub') blocks = await parseEpubFile(revision.storage_path, signal, undefined, revision.hash);
  else {
    const data = await readFile(revision.storage_path);
    if (forPublication || selectedProcessor('text') === 'rust') assertSourceFingerprint(data, revision.hash);
    if (revision.format === 'markdown' || revision.format === 'csv') { const text = decodeSource(data); blocks = parseSource(text, revision.filename, 'markdown', await splitSource(text, signal)); }
    else if (revision.format === 'latex') {
      blocks = [];
      for (const [name, bytes] of Object.entries(sourceFiles(data, revision.filename)).filter(([name]) => name.toLowerCase().endsWith('.tex'))) {
        const text = decodeSource(bytes); blocks.push(...parseSource(text, name, 'tex', await splitSource(text, signal)));
      }
    } else throw new HttpError(422, 'unsupported_format', '该格式尚未支持解析');
  }
  if (blocks.length > 100000) throw new HttpError(413, 'document_too_large', '文档块数超过处理限制');
  return {
    blocks: blocks.map((block) => ({ ...block, locator: { ...block.locator, revision_id: revision.id } })),
    warnings: blocks.length ? (revision.format === 'latex' && revision.mime !== 'application/pdf' ? ['当前索引为源码；编译成功后建立 PDF 索引'] : []) : ['未提取到可检索文本；扫描文档需要启用 OCR/Docling'],
  };
}
