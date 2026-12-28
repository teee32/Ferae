import { basename, extname } from 'node:path';
import { HttpError } from '../errors.js';
import { officeFormats, validateOfficeUploadHeader } from '../tools/formats.js';

export type UploadFormat = 'pdf' | 'epub' | 'markdown' | 'latex' | 'office' | 'csv';
const formats: Record<string, UploadFormat> = { '.pdf': 'pdf', '.epub': 'epub', '.csv': 'csv', '.md': 'markdown', '.markdown': 'markdown', '.tex': 'latex', '.zip': 'latex' };
export function uploadFormat(input: string): { filename: string; extension: string; format: UploadFormat; mime: string } {
  const filename = basename(input.replace(/\\/g, '/')).slice(0, 240);
  if (!filename || filename.includes('\0')) throw new HttpError(400, 'INVALID_FILENAME', '文件名无效');
  const extension = extname(filename).toLowerCase();
  const format = formats[extension] ?? (officeFormats[extension] ? 'office' : undefined);
  if (!format) throw new HttpError(415, 'UNSUPPORTED_FORMAT', '支持 CSV、PDF、EPUB、Markdown、TeX、LaTeX ZIP 和 Office 文档');
  const mime = format === 'csv' ? 'text/csv' : format === 'office' ? officeFormats[extension]! : format === 'pdf' ? 'application/pdf' : format === 'epub' ? 'application/epub+zip' : extension === '.zip' ? 'application/zip' : format === 'latex' ? 'text/x-tex' : 'text/markdown';
  return { filename, extension, format, mime };
}

export const supportedFiles = [...Object.keys(formats), ...Object.keys(officeFormats)].map(ext => {
  const { extension, format, mime } = uploadFormat('document' + ext);
  return { extension, format, mime };
});

export function validateUploadHeader(format: UploadFormat, extension: string, leading: Buffer, bytes: number): void {
  if (bytes === 0) throw new HttpError(400, 'EMPTY_FILE', '上传文件不能为空');
  if (format === 'pdf' && !leading.toString('latin1').includes('%PDF-')) throw new HttpError(415, 'INVALID_PDF', '文件缺少有效的 PDF 标识');
  if (format === 'office' && !validateOfficeUploadHeader(extension, leading)) throw new HttpError(415, 'INVALID_OFFICE', '文件内容与 Office 文档格式不符，请检查文件后重新上传');
  if ((format === 'epub' || extension === '.zip') && !(leading[0] === 0x50 && leading[1] === 0x4b)) throw new HttpError(415, 'INVALID_ARCHIVE', '文件不是 ZIP/EPUB 压缩包');
  if ((format === 'csv' || format === 'markdown' || extension === '.tex') && leading.includes(0)) throw new HttpError(415, 'INVALID_TEXT', '文本文件应使用 UTF-8 编码');
}
