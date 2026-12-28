import { feraeSetting } from '../environment.js';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { db } from '../db.js';
import { config } from '../config.js';
import { HttpError } from '../errors.js';
import { getRevision } from '../research/parsers.js';
import { parsePdf, parsePublishedPdf } from '../research/pdf-parser.js';
import { assertNativeInput } from '../research/input-limits.js';
import { saveBlocks } from '../research/indexer.js';
import { digest } from '../research/text.js';
import type { ParsedBlock, ResearchJob, Revision, WorkerContext } from '../research/types.js';
import { findTool } from './manager.js';
import { eachPdfPage } from './pages.js';
import { runSandboxed } from './sandbox.js';
import { officeFormats } from './formats.js';

async function workspace(): Promise<string> {
  const root = join(config.dataDir, 'tool-work'); await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'task-')); await mkdir(join(directory, 'tmp'), { mode: 0o700 }); return directory;
}
export async function derivedPdf(documentId: string, revisionId: string): Promise<Revision | null> {
  const row = (await db.query<{ revision_id: string }>(`SELECT d.revision_id FROM document_derivatives d
    JOIN document_revisions s ON s.id=d.source_revision_id JOIN document_revisions r ON r.id=d.revision_id
    WHERE d.source_revision_id=$1 AND d.kind='office_pdf' AND s.document_id=$2 AND r.document_id=$2`, [revisionId, documentId])).rows[0];
  return row ? getRevision(documentId, row.revision_id) : null;
}
/** Conversion publishes the immutable derivative and its source index in the same lease-fenced transaction. */
export async function runOfficeConversion(job: ResearchJob, context: WorkerContext): Promise<unknown> {
  if (!job.document_id || !job.revision_id) throw new HttpError(400, 'job_input', '任务缺少资料版本');
  const original = await getRevision(job.document_id, job.revision_id);
  await assertNativeInput(original.storage_path, original.byte_size);
  const existing = await derivedPdf(job.document_id, original.id);
  if (existing) {
    await assertNativeInput(existing.storage_path, existing.byte_size);
    const blocks = (await parsePublishedPdf(existing.storage_path, existing.hash, context.signal)).map(block => ({ ...block, locator: { ...block.locator, revision_id: existing.id } }));
    return saveBlocks(job, blocks, [], context, 'office-pdf-1');
  }
  const extension = extname(original.filename).toLowerCase();
  if (original.format !== 'office' || !officeFormats[extension]) throw new HttpError(415, 'unsupported_office', '不支持该 Office 文件格式');
  const tool = await findTool('libreoffice');
  if (!tool) throw new HttpError(409, 'tool_missing', '请在文档工具中安装 LibreOffice，然后重试转换');
  const directory = await workspace(); let asset: string | undefined; let published = false;
  try {
    await context.checkpoint({ stage: 'converting_office' });
    const input = join(directory, 'source' + extension); const profile = join(directory, 'profile'); const output = join(directory, 'output');
    await mkdir(join(profile, 'user'), { recursive: true }); await mkdir(output);
    await copyFile(original.storage_path, input);
    await writeFile(join(profile, 'user', 'registrymodifications.xcu'), `<?xml version="1.0"?><oor:items xmlns:oor="http://openoffice.org/2001/registry"><item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item><item oor:path="/org.openoffice.Office.Common/Load"><prop oor:name="UpdateLinks" oor:op="fuse"><value>false</value></prop></item></oor:items>`, { mode: 0o600 });
    await runSandboxed(tool, [`-env:UserInstallation=${pathToFileURL(profile).href}`, '--headless', '--norestore', '--nodefault', '--nofirststartwizard', '--convert-to', 'pdf', '--outdir', output, input], directory, context.signal);
    const pdfPath = join(output, 'source.pdf');
    const size = await stat(pdfPath).catch(() => null);
    if (!size?.isFile() || size.size > 100 * 1024 * 1024) throw new HttpError(422, 'office_conversion_failed', '没有生成有效 PDF；请检查文件是否加密、损坏或不受支持。原件已保留。');
    const pdf = await readFile(pdfPath);
    if (pdf.subarray(0, 5).toString() !== '%PDF-') throw new HttpError(422, 'office_conversion_failed', '转换结果不是 PDF，原文件已保留');
    await context.assertActive();
    const id = randomUUID(); asset = join(config.dataDir, 'assets', `${id}.pdf`);
    await mkdir(join(config.dataDir, 'assets'), { recursive: true }); await writeFile(asset, pdf, { mode: 0o600, flag: 'wx' });
    const blocks = (await parsePdf(pdf, context.signal)).map(block => ({ ...block, locator: { ...block.locator, revision_id: id } }));
    const result = await saveBlocks(job, blocks, blocks.length ? [] : ['转换 PDF 没有可提取文字，可继续阅读或选择 OCR'], context, 'office-pdf-1', async client => {
      await client.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status) VALUES($1,$2,$3,$4,'application/pdf',$5,$6,'ready')`, [id, job.document_id, digest(pdf), basename(original.filename, extension) + '.pdf', asset, pdf.length]);
      await client.query(`INSERT INTO document_derivatives(source_revision_id,kind,revision_id,tool_version) VALUES($1,'office_pdf',$2,$3)`, [original.id, id, tool.version]);
    });
    published = true; return { ...result, revision_id: original.id, pdf_revision_id: id };
  } finally {
    await rm(directory, { recursive: true, force: true });
    if (asset && !published) await rm(asset, { force: true }).catch(() => undefined);
  }
}

/** Tesseract TSV gives each word a native page rectangle; model text is never used as source evidence. */
export function parseTesseractTsv(tsv: string, page: number, width: number, height: number, revisionId: string): ParsedBlock[] {
  const groups = new Map<string, { words: string[]; rects: number[][] }>();
  for (const line of tsv.split(/\r?\n/).slice(1)) {
    const columns = line.split('\t');
    if (columns.length < 12 || columns[0] !== '5') continue;
    const text = columns.slice(11).join('\t').trim();
    const [left, top, wordWidth, wordHeight, confidence] = columns.slice(6, 11).map(Number);
    if (!text || ![left, top, wordWidth, wordHeight, confidence].every(Number.isFinite) || confidence! < 0 || left! < 0 || top! < 0 || wordWidth! <= 0 || wordHeight! <= 0 || left! + wordWidth! > width + 1 || top! + wordHeight! > height + 1) continue;
    const key = columns.slice(1, 5).join(':'); const group = groups.get(key) ?? { words: [], rects: [] };
    group.words.push(text); group.rects.push([left! / width, top! / height, wordWidth! / width, wordHeight! / height]); groups.set(key, group);
  }
  return [...groups.values()].flatMap(group => {
    const blocks: ParsedBlock[] = [];
    for (let start = 0; start < group.words.length; start += 100) {
      const text = group.words.slice(start, start + 100).join(' ');
      blocks.push({ text, heading: `第 ${page} 页 · OCR`, locator: { type: 'pdf', revision_id: revisionId, page, rects: group.rects.slice(start, start + 100), quote: text } });
    }
    return blocks;
  });
}
export const ocrLanguages = () => feraeSetting('OCR_LANGUAGES') ?? 'eng+chi_sim';
export async function parseWithLocalOcr(revision: Revision, signal?: AbortSignal): Promise<ParsedBlock[]> {
  if (revision.mime !== 'application/pdf') throw new HttpError(400, 'ocr_pdf_required', 'OCR 需要 PDF 文件；Office 文件请先完成转换');
  const tool = await findTool('tesseract');
  if (!tool) throw new HttpError(409, 'tool_missing', '请先在文档工具中安装 Tesseract，或配置 Docling 服务');
  const language = ocrLanguages();
  if (!/^[a-zA-Z0-9_+-]{1,150}$/.test(language)) throw new HttpError(503, 'ocr_language_config', 'OCR 语言配置无效');
  const directory = await workspace(); const blocks: ParsedBlock[] = [];
  try {
    await eachPdfPage(revision.storage_path, 'all', async page => {
      const input = join(directory, 'page.png'); const output = join(directory, 'result');
      await writeFile(input, page.png, { mode: 0o600 });
      await runSandboxed(tool, [input, output, '-l', language, '-c', 'tessedit_create_tsv=1'], directory, signal);
      const tsvPath = output + '.tsv';
      if ((await stat(tsvPath)).size > 16 * 1024 * 1024) throw new HttpError(413, 'ocr_output_limit', 'OCR 页面输出过大');
      blocks.push(...parseTesseractTsv(await readFile(tsvPath, 'utf8'), page.page, page.width, page.height, revision.id));
      if (blocks.length > 100000) throw new HttpError(413, 'ocr_output_limit', 'OCR 文本块过多，请拆分文档');
      await rm(input, { force: true }); await rm(tsvPath, { force: true });
    }, signal);
    if (!blocks.length) throw new HttpError(422, 'ocr_empty', 'OCR 未识别出文字，请检查扫描清晰度和语言包');
    return blocks;
  } finally { await rm(directory, { recursive: true, force: true }); }
}
