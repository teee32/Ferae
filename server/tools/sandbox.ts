import { feraeSetting } from '../environment.js';
import { access, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { HttpError } from '../errors.js';
import { findProgram, type LocatedTool } from './manager.js';
import { runProcess } from './process.js';

export interface SandboxStatus { available: boolean; kind: 'bubblewrap' | 'macos-sandbox' | 'windows-appcontainer' | 'unavailable'; reason: string | null }
let cachedStatus: Promise<SandboxStatus> | undefined;
export async function sandboxStatus(): Promise<SandboxStatus> {
  cachedStatus ??= checkSandbox(); return cachedStatus;
}
async function checkSandbox(): Promise<SandboxStatus> {
  const bwrap = process.platform === 'linux' ? await findProgram('bwrap') : null;
  if (bwrap) {
    try {
      // Only trusted /bin/true runs in this capability probe, never document input.
      await runProcess(bwrap, ['--unshare-all', '--die-with-parent', '--ro-bind', '/', '/', '--', '/bin/true'], { timeout: 5000, maxOutput: 4096 });
      return { available: true, kind: 'bubblewrap', reason: null };
    } catch { return { available: false, kind: 'unavailable', reason: 'bubblewrap 无法建立隔离环境；请启用用户命名空间或配置独立文档服务。' }; }
  }
  if (process.platform === 'darwin') {
    try { await runProcess('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)(deny network*)', '/usr/bin/true'], { timeout: 5000 }); return { available: true, kind: 'macos-sandbox', reason: null }; } catch { /* Fail closed. */ }
  }
  const windowsHelper = feraeSetting('WINDOWS_SANDBOX_HELPER');
  if (process.platform === 'win32' && windowsHelper) {
    try { await runProcess(windowsHelper, ['--probe'], { timeout: 5000 }); return { available: true, kind: 'windows-appcontainer', reason: null }; } catch { /* Fail closed. */ }
  }
  return { available: false, kind: 'unavailable', reason: process.platform === 'win32' ? '此发行包尚未提供 Windows 文档沙箱；可配置独立文档转换服务。不会无隔离运行文件。' : '需要可用的操作系统文档沙箱；请安装 bubblewrap 或配置独立文档服务。' };
}
export function trustedSystemTool(executable: string): boolean {
  return ['/usr/', '/bin/', '/sbin/', '/opt/homebrew/', '/Library/TeX/', '/Applications/LibreOffice.app/'].some(root => executable.startsWith(root));
}
const quote = (value: string) => '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';

/** Kept separately for review/tests: a working directory is never treated as a sandbox. */
export function macSandboxProfile(work: string, toolRoot: string): string {
  const readable = ['/System', '/usr', '/bin', '/sbin', '/Library/Fonts', '/Library/TeX', '/opt/homebrew', '/private/etc/fonts', toolRoot, work];
  return `(version 1)\n(deny default)\n(allow process-fork process-exec sysctl-read)\n(allow file-read* ${readable.map(path => `(subpath ${quote(path)})`).join(' ')})\n(allow file-read* (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))\n(allow file-write* (subpath ${quote(work)}) (literal "/dev/null"))\n(allow signal (target self))\n`;
}
export async function runSandboxed(tool: LocatedTool | (Omit<LocatedTool, 'id'> & { id: 'ngspice' }), args: string[], workDir: string, signal?: AbortSignal, timeout = 90_000): Promise<string> {
  const status = await sandboxStatus();
  if (!status.available) throw new HttpError(409, 'tool_sandbox_unavailable', status.reason!);
  const work = await realpath(workDir); const executable = await realpath(tool.executable);
  if (!tool.root && !trustedSystemTool(executable)) throw new HttpError(409, 'tool_install_location', '此工具位于非标准目录，无法安全共享其资源；请安装受管理的工具包');
  const root = tool.root ? await realpath(tool.root) : dirname(executable);
  const env: NodeJS.ProcessEnv = { PATH: [dirname(executable), '/usr/bin', '/bin'].join(':'), TMPDIR: join(work, 'tmp'), XDG_CACHE_HOME: join(work, 'tmp'), LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', OMP_THREAD_LIMIT: '1', SAL_USE_VCLPLUGIN: 'gen', openin_any: 'p', openout_any: 'p' };
  if (tool.id === 'tesseract' && tool.root) env.TESSDATA_PREFIX = join(root, 'share', 'tessdata');
  if (status.kind === 'windows-appcontainer') {
    if (!tool.root) throw new HttpError(409, 'tool_install_location', 'Windows 文档沙箱仅运行受管理工具包，不修改系统安装权限');
    return runProcess(feraeSetting('WINDOWS_SANDBOX_HELPER')!, [work, root, executable, ...args], { cwd: work, signal, timeout, env: { ...env, PATH: dirname(executable), SystemRoot: process.env.SystemRoot, TEMP: join(work, 'tmp'), TMP: join(work, 'tmp') } });
  }
  if (status.kind === 'macos-sandbox') return runProcess('/usr/bin/sandbox-exec', ['-p', macSandboxProfile(work, root), executable, ...args], { cwd: work, env, signal, timeout });
  // ngspice calls libc tmpfile(), which ignores TMPDIR on Linux. Provide
  // a private bounded /tmp even when the working copy lives on another volume.
  const scratch = tool.id === 'ngspice' ? ['--size', String(16 * 1024 ** 2), '--tmpfs', '/tmp'] : ['--dir', '/tmp'];
  if (tool.id === 'ngspice' && tool.root) env.SPICE_SCRIPTS = join(root, 'share', 'ngspice', 'scripts');
  const bwrap = (await findProgram('bwrap'))!;
  const mounts = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc/fonts', '/etc/texmf', '/etc/paperspecs', '/etc/papersize', '/var/lib/texmf', '/var/cache/fontconfig', '/etc/ld.so.cache', '/etc/alternatives', root];
  const binds: string[] = [];
  const seen = new Set<string>();
  for (const path of mounts) {
    try {
      await access(path); const normalized = resolve(path);
      if (seen.has(normalized) || [...seen].some(parent => normalized.startsWith(parent + '/'))) continue;
      seen.add(normalized); binds.push('--ro-bind', path, path);
    } catch { /* Not every distribution uses each system directory. */ }
  }
  if (tool.id === 'libreoffice') {
    // The generic VCL plugin can require X11 even with --headless. Give
    // the server backend a per-attempt home and keep host profiles private.
    env.SAL_USE_VCLPLUGIN = 'svp';
    env.HOME = join(work, 'tmp');
    // Debian/Ubuntu's fundamentalrc looks for the Writer registry in /etc.
    // Reuse only the package defaults already readable below /usr. Never
    // expose site registry overrides, printer settings or soffice.sh.
    const defaults = '/usr/lib/libreoffice/share/.registry';
    if (!tool.root && executable === '/usr/lib/libreoffice/program/soffice' &&
        await realpath(defaults).catch(() => null) === defaults) {
      binds.push('--ro-bind', defaults, '/etc/libreoffice/registry');
    }
  }
  return runProcess(bwrap, ['--unshare-all', '--die-with-parent', '--new-session', ...scratch, ...binds, '--proc', '/proc', '--dev', '/dev', '--bind', work, work, '--chdir', work, '--', executable, ...args], { cwd: work, env, signal, timeout });
}
