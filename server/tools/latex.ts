import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { config } from '../config.js';
import { HttpError } from '../errors.js';
import { safeArchivePath } from '../research/sources.js';
import { findTool } from './manager.js';
import { runSandboxed } from './sandbox.js';

export async function runLocalLatex(files: Record<string, Uint8Array>, main: string, signal?: AbortSignal): Promise<{ pdf_base64: string; synctex_base64?: string; log: string }> {
  const tool = await findTool('xelatex') ?? await findTool('tectonic');
  if (!tool) throw new HttpError(503, 'compiler_unavailable', '请在文档工具中安装 LaTeX 工具包，或配置隔离编译服务');
  const root = join(config.dataDir, 'tool-work'); await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'latex-')); const out = join(directory, 'output');
  try {
    await mkdir(out); await mkdir(join(directory, 'tmp'));
    let bytes = 0;
    for (const [name, data] of Object.entries(files)) {
      bytes += data.length;
      if (bytes > 100 * 1024 * 1024) throw new HttpError(413, 'latex_project_large', 'LaTeX 工程超过处理限制');
      const path = join(directory, safeArchivePath(name)); await mkdir(dirname(path), { recursive: true }); await writeFile(path, data, { mode: 0o600, flag: 'wx' });
    }
    const input = safeArchivePath(main);
    // xelatex is often a symlink to xetex; explicit format survives canonicalized paths.
    const args = tool.id === 'xelatex' ? ['-fmt=xelatex', '-no-shell-escape', '-interaction=nonstopmode', '-halt-on-error', '-synctex=1', '-output-directory=' + out, input] : ['--untrusted', '--only-cached', '--keep-logs', '--synctex', '--outdir', out, input];
    const log = await runSandboxed(tool, args, directory, signal);
    const name = basename(main, extname(main)); const pdfPath = join(out, name + '.pdf');
    if ((await stat(pdfPath)).size > 100 * 1024 * 1024) throw new HttpError(413, 'latex_pdf_large', '编译 PDF 过大');
    const pdf = await readFile(pdfPath);
    if (pdf.subarray(0, 5).toString() !== '%PDF-') throw new HttpError(422, 'latex_compile_failed', '编译器没有生成有效 PDF');
    const synctex = await readFile(join(out, name + '.synctex.gz')).catch(() => null);
    return { pdf_base64: pdf.toString('base64'), ...(synctex ? { synctex_base64: synctex.toString('base64') } : {}), log: log.slice(-100000) };
  } finally { await rm(directory, { recursive: true, force: true }); }
}
