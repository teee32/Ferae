import { feraeSetting } from '../environment.js';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, chmod, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { config } from '../config.js';
import { HttpError } from '../errors.js';
import { runProcess } from './process.js';
import { pdfEngineVersion } from './pdf-health.js';

export const toolIds = ['libreoffice', 'tesseract', 'xelatex', 'tectonic', 'poppler'] as const;
export type ToolId = typeof toolIds[number];
const fileSchema = z.object({ path: z.string().min(1).max(1000), source: z.string().min(1), size: z.number().int().min(0).max(1024 ** 3), sha256: z.string().regex(/^[a-f0-9]{64}$/i), executable: z.boolean().optional() });
const packageSchema = z.object({ id: z.enum(toolIds), platform: z.enum(['darwin', 'win32', 'linux']), arch: z.enum(['arm64', 'x64']), version: z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/), executable: z.string().min(1), license: z.string().min(1).max(300), files: z.array(fileSchema).min(1).max(30000) });
const manifestSchema = z.object({ version: z.literal(1), packages: z.array(packageSchema).max(50) });
type ToolPackage = z.infer<typeof packageSchema>;
export interface LocatedTool { id: ToolId; executable: string; root: string | null; version: string | null; source: 'managed' | 'system' }
export interface Installation { id: string; tool: ToolId; status: 'running' | 'succeeded' | 'failed' | 'cancelled'; completed_bytes: number; total_bytes: number; error: string | null }
const jobs = new Map<ToolId, { state: Installation; controller: AbortController; completion?: Promise<void> }>();
const names: Record<ToolId, string[]> = { libreoffice: ['soffice'], tesseract: ['tesseract'], xelatex: ['xelatex'], tectonic: ['tectonic'], poppler: [] };
export const toolsDirectory = () => resolve(feraeSetting('TOOLS_DIR') ?? join(config.dataDir, 'tools'));

export function safeToolPath(base: string, value: string): string {
  if (!value || /[\\:]/.test(value) || [...value].some(character => character.charCodeAt(0) < 32) || value.startsWith('/') || value.split('/').some(part => part === '..' || part === '.' || !part || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw new HttpError(400, 'invalid_tool_manifest', '工具清单包含无效路径');
  const path = resolve(base, value); const rel = relative(base, path);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new HttpError(400, 'invalid_tool_manifest', '工具清单路径越界');
  return path;
}
export function validateToolPackage(value: unknown): ToolPackage {
  const item = packageSchema.parse(value); const base = resolve('/tool-package');
  safeToolPath(base, item.version);
  const paths = new Set<string>(); let total = 0;
  for (const file of item.files) {
    safeToolPath(base, file.path);
    const key = file.path.toLowerCase();
    if (paths.has(key)) throw new HttpError(400, 'invalid_tool_manifest', '工具清单包含重复路径');
    paths.add(key); total += file.size;
    if (total > 3 * 1024 ** 3) throw new HttpError(413, 'tool_package_limit', '工具包超过大小限制');
    const url = new URL(file.source);
    if (!['https:', 'file:', 'bundle:'].includes(url.protocol) || url.username || url.password || url.hash) throw new HttpError(400, 'invalid_tool_manifest', '工具来源必须是可信 HTTPS 地址或随包文件');
    if (url.protocol === 'bundle:') safeToolPath(base, url.pathname);
  }
  safeToolPath(base, item.executable);
  if (!item.files.some(file => file.path === item.executable && file.executable)) throw new HttpError(400, 'invalid_tool_manifest', '工具清单缺少可执行文件');
  if (item.id === 'poppler') {
    const suffix = item.platform === 'win32' ? '.exe' : '';
    for (const executable of ['pdfinfo', 'pdftotext', 'pdftoppm']) {
      if (!item.files.some(file => file.path === `bin/${executable}${suffix}` && file.executable)) throw new HttpError(400, 'invalid_tool_manifest', 'PDF 组件缺少完整的处理工具');
    }
    if (!item.files.some(file => file.path === 'pdf-engine.json')) throw new HttpError(400, 'invalid_tool_manifest', 'PDF 组件缺少引擎版本与许可证清单');
  }
  return item;
}
async function packages(): Promise<ToolPackage[]> {
  const path = feraeSetting('TOOL_MANIFEST_FILE');
  if (!path) return [];
  const raw = await readFile(path, 'utf8');
  if (raw.length > 16 * 1024 * 1024) throw new HttpError(413, 'tool_manifest_limit', '工具清单过大');
  return manifestSchema.parse(JSON.parse(raw)).packages.map(validateToolPackage).filter(item => item.platform === process.platform && item.arch === process.arch);
}
export async function findProgram(program: string): Promise<string | null> {
  const candidates = isAbsolute(program) ? [program] : (process.env.PATH ?? '').split(delimiter).filter(Boolean).flatMap(dir => process.platform === 'win32' ? [join(dir, program + '.exe'), join(dir, program)] : [join(dir, program)]);
  for (const path of candidates) {
    try { if (!(await stat(path)).isFile()) continue; await access(path, process.platform === 'win32' ? 0 : 1); return await realpath(path); } catch { /* Try the next installed location. */ }
  }
  return null;
}
export async function findTool(id: ToolId): Promise<LocatedTool | null> {
  const root = toolsDirectory();
  try {
    const installed = JSON.parse(await readFile(join(root, id, 'current.json'), 'utf8')) as { version: string; executable: string };
    if (!/^[a-zA-Z0-9._-]{1,80}$/.test(installed.version)) throw new Error('Invalid installed version');
    const home = join(root, id, installed.version);
    const executable = safeToolPath(home, installed.executable);
    const canonical = await realpath(executable);
    if (relative(home, canonical).startsWith('..')) throw new Error('Invalid installed executable');
    await access(canonical, process.platform === 'win32' ? 0 : 1);
    return { id, executable: canonical, root: home, version: installed.version, source: 'managed' };
  } catch { /* No valid managed installation; inspect system paths. */ }
  const extra = id === 'libreoffice' ? process.platform === 'darwin' ? ['/Applications/LibreOffice.app/Contents/MacOS/soffice'] : process.platform === 'win32' ? [join(process.env.ProgramFiles ?? 'C:\\Program Files', 'LibreOffice/program/soffice.exe')] : [] : [];
  for (const name of [...names[id], ...extra]) {
    const executable = await findProgram(name);
    if (executable) return { id, executable, root: null, version: null, source: 'system' };
  }
  return null;
}
export async function listTools(): Promise<{ items: { id: ToolId; installed: boolean; source: string | null; version: string | null; installable: boolean; package_version: string | null; package_bytes: number | null; license: string | null; installation: Installation | null }[] }> {
  const available = await packages();
  return { items: await Promise.all(toolIds.map(async id => {
    const tool = await findTool(id); const item = available.find(entry => entry.id === id);
    return { id, installed: !!tool, source: tool?.source ?? null, version: tool?.version ?? null, installable: !!item, package_version: item?.version ?? null, package_bytes: item ? item.files.reduce((sum, file) => sum + file.size, 0) : null, license: item?.license ?? null, installation: jobs.get(id)?.state ?? null };
  })) };
}
async function copyVerifiedFile(file: z.infer<typeof fileSchema>, target: string, signal: AbortSignal, progress: (bytes: number) => void): Promise<void> {
  const url = new URL(file.source); let input: Readable;
  if (url.protocol === 'bundle:') {
    const manifest = feraeSetting('TOOL_MANIFEST_FILE');
    if (!manifest) throw new HttpError(409, 'tool_package_unavailable', '缺少工具包目录');
    const base = dirname(resolve(manifest)); const path = await realpath(safeToolPath(base, url.pathname));
    if (relative(base, path).startsWith('..')) throw new HttpError(400, 'invalid_tool_manifest', '工具包文件越界');
    input = createReadStream(path);
  }
  else if (url.protocol === 'file:') input = createReadStream(fileURLToPath(url));
  else {
    const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]), redirect: 'error' });
    if (!response.ok || !response.body) throw new HttpError(502, 'tool_download_failed', '工具包下载失败，请检查网络后重试');
    const length = response.headers.get('content-length');
    if (length !== null && Number(length) !== file.size) { await response.body.cancel(); throw new HttpError(502, 'tool_integrity', '工具包大小与清单不符'); }
    input = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>);
  }
  const hash = createHash('sha256'); let length = 0;
  const meter = new Transform({ transform(chunk: Buffer, _encoding, done) {
    length += chunk.length;
    if (length > file.size) { done(new HttpError(502, 'tool_integrity', '工具包超出声明大小')); return; }
    hash.update(chunk); progress(chunk.length); done(null, chunk);
  } });
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await pipeline(input, meter, createWriteStream(target, { flags: 'wx', mode: 0o600 }), { signal });
  if (length !== file.size || hash.digest('hex') !== file.sha256.toLowerCase()) throw new HttpError(502, 'tool_integrity', '工具包校验失败，未替换已有安装');
  if (file.executable) await chmod(target, 0o700);
}
async function sameInstalledPackage(item: ToolPackage, target: string, signal: AbortSignal): Promise<boolean> {
  for (const file of item.files) {
    signal.throwIfAborted();
    const path = safeToolPath(target, file.path);
    try {
      if ((await stat(path)).size !== file.size) return false;
      const canonical = await realpath(path); if (relative(target, canonical).startsWith('..')) return false;
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path)) { signal.throwIfAborted(); hash.update(chunk); }
      if (hash.digest('hex') !== file.sha256.toLowerCase()) return false;
    } catch (error) { if (signal.aborted) throw error; return false; }
  }
  return true;
}
export async function installTool(id: ToolId): Promise<Installation> {
  const active = jobs.get(id); if (active?.state.status === 'running') return active.state;
  const item = (await packages()).find(entry => entry.id === id);
  if (!item) throw new HttpError(409, 'tool_package_unavailable', '当前发行包没有此平台的受校验工具包，请由管理员安装工具或配置工具清单');
  const state: Installation = { id: randomUUID(), tool: id, status: 'running', completed_bytes: 0, total_bytes: item.files.reduce((sum, file) => sum + file.size, 0), error: null };
  const controller = new AbortController(); const task = { state, controller, completion: undefined as Promise<void> | undefined }; jobs.set(id, task);
  task.completion = (async () => {
    const home = join(toolsDirectory(), id); const stage = join(home, '.install-' + state.id); const target = join(home, item.version);
    try {
      await mkdir(stage, { recursive: true, mode: 0o700 });
      for (const file of item.files) await copyVerifiedFile(file, safeToolPath(stage, file.path), controller.signal, bytes => { state.completed_bytes += bytes; });
      controller.signal.throwIfAborted();
      // A version is immutable. Never replace an existing version in place.
      let exists = false;
      try { await stat(target); exists = true; }
      catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
      if (exists) {
        if (!await sameInstalledPackage(item, target, controller.signal)) throw new HttpError(409, 'tool_version_exists', '同版本工具目录与清单不一致；请使用新版本，已有安装保持不变');
      } else await rename(stage, target);
      const pointer = join(home, '.current-' + state.id + '.json');
      await writeFile(pointer, JSON.stringify({ version: item.version, executable: item.executable }), { mode: 0o600, flag: 'wx' });
      await rename(pointer, join(home, 'current.json')); state.status = 'succeeded';
    } catch (error) {
      state.status = controller.signal.aborted ? 'cancelled' : 'failed';
      state.error = error instanceof HttpError ? error.message : '工具安装失败；已有工具未被替换，可检查磁盘空间及网络后重试';
    } finally { await rm(stage, { recursive: true, force: true }).catch(() => undefined); }
  })();
  return state;
}
export function cancelToolInstallation(id: ToolId): Installation | null {
  const job = jobs.get(id); if (job?.state.status === 'running') job.controller.abort();
  return job?.state ?? null;
}
export async function stopToolInstallations(): Promise<void> {
  for (const job of jobs.values()) if (job.state.status === 'running') job.controller.abort();
  await Promise.all([...jobs.values()].map(job => job.completion));
}
export async function probeTool(id: ToolId): Promise<{ id: ToolId; version: string }> {
  const tool = await findTool(id);
  if (!tool) throw new HttpError(409, 'tool_missing', '未检测到文档工具，请先安装');
  if (id === 'poppler') {
    const version = process.env.PDF_SERVICE_URL ? await pdfEngineVersion(process.env.PDF_SERVICE_URL).catch(() => null) : null;
    if (!version) throw new HttpError(503, 'pdf_service_unavailable', 'PDF 组件已安装，但隔离处理服务尚未就绪；请检查服务状态');
    return { id, version };
  }
  const version = await runProcess(tool.executable, ['--version'], { timeout: 5000, maxOutput: 16000 });
  return { id, version: version.split(/\r?\n/).find(line => line.trim())?.slice(0, 250) ?? '已安装' };
}
