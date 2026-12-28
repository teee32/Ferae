import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { invalid, json, type Files } from '../../plugins/adapter-input.js';
import { readExtension } from '../../plugins/extensions.js';
import type { LocalServer, NormalizedPackage } from '../../plugins/model.js';
import type { Package, PackageFile } from '../../plugins/store.js';
import { digest } from '../../research/text.js';
import { cliPrograms, execution, hash, toolSchema, type ExecutionPlan, type ExecutionTool } from './schema.js';

export { cliPrograms, limits, supportsLinuxTool, type ExecutionPlan, type ExecutionTool } from './schema.js';
export type ServerModel = Pick<NormalizedPackage, 'tool_servers'> & Partial<Pick<NormalizedPackage, 'format'>>;

function validateTool(tool: ExecutionTool, files: Files, hashes: Map<string, string>) {
  const { name, entry, runtime, inputs, outputs, dependencies } = tool;
  const unique = (names: string[]) => new Set(names).size === names.length;
  if (!unique(inputs) || !unique(outputs) || !unique(dependencies.map(d => d.name.toLowerCase()))) {
    invalid(name + ' 的文件名或依赖重复');
  }
  if (runtime === 'cli') {
    if (!cliPrograms.some(p => p === entry) || tool.stdio || outputs.length > 1) {
      invalid('不支持此本机程序或输出声明');
    }
  } else if (!files.get(entry)?.byteLength) invalid(name + ' 没有有效的包内入口');
  if (tool.stdio && (inputs.length || outputs.length)) invalid('stdio 服务器不允许直接访问文件版本');
  for (const dep of dependencies) {
    const bytes = files.get(dep.path);
    // A large archive can be referenced by many tools. Hash each path once
    // to keep synchronous installation work bounded by package bytes.
    if (bytes && !hashes.has(dep.path)) hashes.set(dep.path, digest(bytes));
    if (!bytes || hashes.get(dep.path) !== dep.sha256) invalid('执行依赖缺失或摘要不匹配');
    if (!(runtime === 'python' && dep.path.endsWith('.whl') && !dep.name.includes('/')) &&
        !(runtime === 'node' && /\.(?:tgz|tar\.gz)$/u.test(dep.path))) {
      invalid('仅支持归档内的纯 Python wheel 和 npm tarball');
    }
  }
}

// Commands are descriptors, never shell input. A runtime that resolves or downloads
// a package (npx, uvx, etc.) has no installation or execution authority here.
function fromStdio(server: LocalServer, files: Files): ExecutionTool | undefined {
  if (server.cwd && !['.', './', '/plugin'].includes(server.cwd)) return;
  if (Object.keys(server.env).length || server.args.some(arg => !('literal' in arg))) return;
  const runtime = ['python', 'python3'].includes(server.command) ? 'python'
    : server.command === 'node' ? 'node' : server.command === 'sh' ? 'sh' : undefined;
  if (!runtime) return;
  const [first, ...args] = server.args.map(arg => 'literal' in arg ? arg.literal : '');
  if (!first || first.startsWith('-')) return;
  const entry = first.replace(/^(?:\.\/|\/plugin\/)/u, '');
  if (!files.get(entry)?.byteLength) return;
  const parsed = toolSchema.safeParse({ name: server.name, runtime, entry, args, stdio: true });
  return parsed.success ? parsed.data : undefined;
}

/** Pure installation preview. Never starts a process or installs dependencies. */
export function inspectExecution(files: Files, model?: ServerModel): ExecutionPlan {
  const plan: ExecutionPlan = { schema_version: 1, network: 'none', tools: [], diagnostics: [] };
  if (files.has('plugin.json') && (!model?.format || model.format === 'agent-plugin')) {
    const { extensions } = json(files, 'plugin.json');
    const extension = readExtension(extensions, 'ferae-execution');
    if (extension) {
      const parsed = execution.safeParse(extension.value);
      if (!parsed.success) invalid(extension.key + '.' + parsed.error.issues[0].path.join('.') + ' 声明无效');
      const hashes = new Map<string, string>();
      for (const tool of parsed.data.tools) {
        validateTool(tool, files, hashes);
        plan.tools.push(tool);
      }
    }
  }
  for (const server of model?.tool_servers ?? []) {
    if (server.transport !== 'stdio') continue;
    const tool = fromStdio(server, files);
    if (tool) plan.tools.push(tool);
    else plan.diagnostics.push({ code: 'stdio_requires_bundled_entry', path: server.name });
  }
  if (plan.tools.length > 64 || new Set(plan.tools.map(t => t.name)).size !== plan.tools.length) {
    invalid('执行工具名称重复或过多');
  }
  return plan;
}

function checkIndex(index: PackageFile[], expected: string) {
  if (!hash.safeParse(expected).success || index.length > 2000 ||
      index.reduce((sum, f) => sum + f.size, 0) > 64 * 1024 ** 2) invalid('执行包超限或摘要无效');
  let previous: string | undefined;
  const sorted = index.map(({ path, size, sha256 }) => {
    if (typeof path !== 'string' || path.length > 4096 || path.split('/').length > 12 ||
        path.split('/').some(s => !s || s === '.' || s === '..' || Buffer.byteLength(s) > 255) ||
        /[\\:\p{Cc}\p{Cs}]/u.test(path) || (previous !== undefined && previous >= path) ||
        !hash.safeParse(sha256).success || !Number.isSafeInteger(size) || size < 0 || size > 16 * 1024 ** 2) {
      invalid('执行包目录无效');
    }
    previous = path;
    // Rebuild key order. The persisted jsonb index does not preserve it.
    return { path, size, sha256 };
  });
  if (digest(JSON.stringify(sorted)) !== expected) invalid('执行包目录摘要不匹配');
}

/** Snapshot bytes before any asynchronous approval checks. */
export function verifiedFiles(files: Files, packageDigest: string) {
  const sorted = [...files.keys()].sort();
  const index = sorted.map(path => {
    const data = files.get(path)!;
    return { path, sha256: digest(data), size: data.byteLength };
  });
  checkIndex(index, packageDigest);
  return new Map(sorted.map(path => [path, Buffer.from(files.get(path)!)] as const));
}

export async function loadExecutionPackage(pkg: Pick<Package, 'digest' | 'files'>) {
  checkIndex(pkg.files, pkg.digest);
  const { config } = await import('../../config.js');
  const root = join(config.dataDir, 'plugins', pkg.digest);
  const files = new Map<string, Buffer>();
  for (const { path, size, sha256 } of pkg.files) {
    const handle = await open(join(root, sha256), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch(() => invalid('执行包文件缺失'));
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== size) invalid('执行包文件无效');
      const bytes = await handle.readFile();
      if (bytes.length !== size || digest(bytes) !== sha256) invalid('执行包文件摘要不匹配');
      files.set(path, bytes);
    } finally { await handle.close(); }
  }
  return files;
}
