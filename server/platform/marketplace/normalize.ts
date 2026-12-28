import { invalid, json, object, string, type Files } from '../../plugins/adapter-input.js';
import { inspectPackage, pluginSchema } from '../../plugins/adapters.js';
import type { NormalizedPackage } from '../../plugins/model.js';
import { digest } from '../../research/text.js';
import { agent11, claude, codex, fromCodex, fromMarketplace, fromOpenCode, fromRegistry, guard, portable } from './convert.js';
import { select } from './entries.js';
import { openCodePaths } from './opencode.js';
import { maxArchive, tooLarge, type Ecosystem } from './sources.js';

export interface ImportInfo { ecosystem: Ecosystem; converted: boolean; diagnostics: string[] }
export interface Normalized extends ImportInfo { files: Map<string, Buffer>; model: NormalizedPackage; entry?: string }

// Adding a synthetic manifest must not bypass the archive's count, size,
// alias or directory constraints. Synthetic names are constants only.
function checkTree(files: Files) {
  if (files.size > 2000) throw tooLarge();
  const seen = new Map<string, string>();
  let bytes = 0;
  for (const [name, data] of files) {
    if ((bytes += data.length) > maxArchive) throw tooLarge();
    let path = '';
    for (const part of name.split('/')) {
      path = path ? path + '/' + part : part;
      const key = path.normalize('NFC').toUpperCase().normalize('NFC');
      if (seen.has(key) && seen.get(key) !== path || path !== name && files.has(path)) invalid('兼容清单与已有文件名冲突');
      seen.set(key, path);
    }
  }
}

/** Input must have passed readImport/unpackPlugin. Never evaluate package code. */
export function normalizeImport(input: Files, format?: string, selection?: string): Normalized {
  const { files, row, shared = false } = select(input, selection);
  const diagnostics: string[] = [];
  const root = files.has('plugin.json') && (!format || format === 'agent-plugin') ? json(files, 'plugin.json') : undefined;
  let ecosystem = row?.ecosystem;
  let converted = false;
  let view: Files = files;
  let version: string | undefined;
  if (row?.server) {
    fromRegistry(files, row.server, diagnostics);
    format = 'claude-plugin';
    converted = true;
  } else if (row?.ecosystem === 'claude-marketplace' && row.plugin) {
    fromMarketplace(files, row.plugin, shared, diagnostics);
    format = 'claude-plugin';
    converted = true;
  } else if (row?.ecosystem === 'agent-skill') {
    format = 'agent-skill';
  } else if (row?.ecosystem === 'codex-marketplace' || !format && !root && files.has(codex) && !files.has(claude)) {
    fromCodex(files, string(row?.plugin?.name), diagnostics);
    ecosystem ??= 'codex-plugin';
    format = 'claude-plugin';
    converted = true;
  } else if (root?.$schema === agent11 ||
      root?.$schema === pluginSchema && typeof root.name === 'string' && root.name.includes('.')) {
    view = portable(files, root, diagnostics);
    version = root.$schema === agent11 ? '1.1.0' : '1.0.0';
    format = 'agent-plugin';
    converted = true;
  } else if (root?.$schema && root.$schema !== pluginSchema) {
    invalid('不支持此 Agent Plugins 版本，请提供 1.0.0 或 1.1.0 清单');
  } else if (!format && !root && !files.has(claude) && openCodePaths.some(path => files.has(path))) {
    checkTree(files);
    fromOpenCode(files, diagnostics);
    ecosystem = 'opencode';
    format = 'claude-plugin';
    converted = true;
  } else if (!format && !root && !files.has(claude) && (files.has('.mcp.json') || files.has('mcp.json'))) {
    const path = files.has('.mcp.json') ? '.mcp.json' : 'mcp.json';
    const servers = json(files, path);
    const id = Object.keys(object(servers.mcpServers) ? servers.mcpServers : servers).sort().join('\n');
    files.set(claude, Buffer.from(JSON.stringify({ name: 'mcp-' + digest(id).slice(0, 12), mcpServers: './' + path })));
    ecosystem = 'mcp';
    format = 'claude-plugin';
    converted = true;
  }
  if (files.has('skill.md') && !files.has('SKILL.md')) {
    files.set('SKILL.md', files.get('skill.md')!);
    files.delete('skill.md');
    converted = true;
  }
  const paths = [...files.keys()];
  if (paths.some(path => /(?:^|\/)mcp-app\.html$/.test(path))) {
    const hint = 'MCP Apps HTML 无法直接挂载，请将界面适配为领域 SDK Worker 并单独声明工具';
    if (!format && !root && !files.has(claude) && !files.has('SKILL.md') &&
        !paths.some(path => /^(skills|commands)\//.test(path))) invalid(hint);
    diagnostics.push(hint);
  }
  guard(files);
  checkTree(files);
  const model = inspectPackage(view, format);
  if (version) model.spec_version = version;
  if (row?.ecosystem === 'agent-skill' && model.name !== row.dir!.split('/').at(-1)) {
    invalid('SKILL.md 名称与目录不符，请核对所选技能');
  }
  if (model.version && model.version.length > 128) invalid('版本说明超过 128 个字符');
  return { files, model, ecosystem: ecosystem ?? model.format, entry: row?.entry,
    converted, diagnostics: diagnostics.slice(0, 128) };
}
