import { feraeSetting } from '../environment.js';
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from '../config.js';
import { ProcessingWorker } from '../processing/client.js';
import { processor, workerExecutable, PROCESSING_ENGINE } from '../processing/config.js';
import { NATIVE_INPUT_LIMIT_BYTES } from '../research/input-limits.js';
import { MAX_PDF_BYTES } from '../pdf/config.js';
import { findTool } from './manager.js';
import { pdfEngineVersion } from './pdf-health.js';
import { ocrLanguages } from './documents.js';
import { MAX_OCR_PAGES } from './pages.js';
import { runSandboxed, sandboxStatus } from './sandbox.js';

async function checkWorker() {
  const executable = workerExecutable();
  try { await access(executable, process.platform === 'win32' ? 0 : 1); }
  catch { return { available: false, state: 'missing', engine_version: null }; }
  const probe = new ProcessingWorker(feraeSetting('PROCESSING_ROOT') ?? config.dataDir, executable);
  try {
    const operations = await probe.capabilities();
    if (!operations.includes('split_utf16')) throw new Error('Missing text operation');
    return { available: true, state: 'ready', engine_version: PROCESSING_ENGINE };
  } catch { return { available: false, state: 'failed', engine_version: null }; }
  finally { probe.close(); }
}

async function checkOcr() {
  const languages = ocrLanguages();
  const tool = await findTool('tesseract');
  if (!tool) return { available: false, languages, reason: '尚未安装 Tesseract' };
  const sandbox = await sandboxStatus();
  if (!sandbox.available) return { available: false, languages, reason: sandbox.reason };
  const root = join(config.dataDir, 'tool-work');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'probe-'));
  try {
    await mkdir(join(directory, 'tmp'), { mode: 0o700 });
    const output = await runSandboxed(tool, ['--list-langs'], directory, undefined, 5000);
    const installed = new Set(output.split(/\r?\n/u).map(line => line.trim()));
    const missing = languages.split('+').filter(lang => !installed.has(lang));
    return { available: missing.length === 0, languages, reason: missing.length ? `缺少 OCR 语言包 ${missing.join('、')}` : null };
  } catch { return { available: false, languages, reason: '无法在文档沙箱中运行 Tesseract' }; }
  finally { await rm(directory, { recursive: true, force: true }); }
}

let cached: { key: string; until: number; result: Promise<[Awaited<ReturnType<typeof checkWorker>>, Awaited<ReturnType<typeof checkOcr>>]> } | undefined;
export async function processingStatus() {
  const key = JSON.stringify([workerExecutable(), feraeSetting('PROCESSING_ROOT'), ocrLanguages(), feraeSetting('TOOLS_DIR')]);
  if (!cached || cached.key !== key || Date.now() >= cached.until) {
    cached = { key, until: Date.now() + 15000, result: Promise.all([checkWorker(), checkOcr()]) };
  }
  const [worker, ocr] = await cached.result;
  const rust = { ...worker, text: processor('text'), epub: processor('epub'), pdf_text: processor('pdf_text'), structure: processor('structure'), files: processor('file') };
  const parsers = { ocr, docling_configured: Boolean(process.env.DOCLING_SERVICE_URL), max_bytes: NATIVE_INPUT_LIMIT_BYTES, max_ocr_pages: MAX_OCR_PAGES, max_pdf_bytes: MAX_PDF_BYTES };
  const mode = feraeSetting('PDF_PROFILE') ?? 'external-pdf';
  const local = mode === 'full' || mode === 'modular';
  const installed = local ? await findTool('poppler') : null;
  let state: 'not_installed' | 'not_configured' | 'installed' | 'available' | 'failed' | 'unreachable' = local && !installed ? 'not_installed' : !process.env.PDF_SERVICE_URL ? local ? 'installed' : 'not_configured' : 'unreachable';
  let engineVersion: string | null = installed?.version ?? null;
  if (state === 'unreachable') {
    try {
      const version = await pdfEngineVersion(process.env.PDF_SERVICE_URL!);
      if (version) { state = 'available'; engineVersion = version; }
      else state = 'failed';
    } catch { state = local ? 'failed' : 'unreachable'; }
  }
  return { rust, parsers, pdf_service: { mode, state, engine_version: engineVersion } };
}
