import { component, invalid, json, object, string, type Fields, type Files } from '../../plugins/adapter-input.js';
import { unpackPlugin } from '../../plugins/archive.js';
import { digest } from '../../research/text.js';
import { openCodePaths, readOpenCode } from './opencode.js';
import { selector, tooLarge, type Ecosystem } from './sources.js';

const claude = '.claude-plugin/plugin.json';
const codex = '.codex-plugin/plugin.json';
export const catalogs = [
  ['.claude-plugin/marketplace.json', 'claude'],
  ['.agents/plugins/marketplace.json', 'codex'],
  ['.agents/plugins/api_marketplace.json', 'codex-api'],
  ['marketplace.json', 'claude'],
] as const;
const markers = [claude, codex, 'plugin.json', 'SKILL.md', 'skill.md', 'mcp.json', '.mcp.json', ...openCodePaths,
  'server.json', ...catalogs.map(([path]) => path)];
export interface Entry {
  entry: string;
  title: string;
  description: string;
  version: string;
  ecosystem: Ecosystem;
  level?: 'refused' | 'unsupported';
  reason?: string;
}
interface Choice extends Entry {
  dir?: string;
  plugin?: Fields;
  server?: Fields;
}
const validName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const many = () => invalid('归档包含多个可安装组件，请先选择目录条目');
export function marketDirectory(source: string, base: string | null) {
  const relative = base && !source.startsWith('./') && validName.test(source)
    ? base.replace(/\/$/, '') + '/' + source : source;
  return relative === './' || relative === '.' ? '' : component(relative);
}

function scope(files: Files, root: string) {
  const prefix = root ? root + '/' : '';
  const selected = new Map<string, Buffer>();
  for (const [path, bytes] of files) {
    if (path.startsWith(prefix)) selected.set(path.slice(prefix.length), bytes);
  }
  if (!selected.size) invalid('归档内缺少已选插件目录');
  return selected;
}

export async function readImport(data: Buffer, filename: string) {
  if (filename === 'opencode.json' || filename === 'opencode.jsonc') {
    if (data.length > 1024 ** 2) throw tooLarge();
    const files = new Map([[filename, data]]);
    readOpenCode(files, filename);
    return files;
  }
  if (filename.endsWith('.json')) {
    if (data.length > 1024 ** 2) throw tooLarge();
    let path = ['server.json', 'plugin.json', '.mcp.json', 'mcp.json', 'marketplace.json']
      .includes(filename) ? filename : 'server.json';
    const input = json(new Map([[path, data]]), path);
    if (path === 'server.json' && input.mcpServers !== undefined) path = '.mcp.json';
    if (path === 'server.json' && input.plugins !== undefined) path = 'marketplace.json';
    return new Map([[path, data]]);
  }
  const files = await unpackPlugin(data, filename === 'skill.md' ? 'SKILL.md' : filename);
  const first = files.keys().next().value!;
  const top = first.split('/')[0];
  // GitHub adds exactly one wrapper directory. Never recursively peel real
  // plugin subdirectories such as .claude-plugin, commands or skills.
  if (!['skills', 'commands', '.opencode', '.claude-plugin', '.codex-plugin', '.agents'].includes(top) &&
      [...files.keys()].every(p => p.startsWith(top + '/')) &&
      [...files.keys()].some(p => markers.includes(p.slice(top.length + 1)) || p.startsWith(top + '/skills/'))) {
    return scope(files, top);
  }
  return files;
}

function marketChoices(files: Files) {
  const choices: Choice[] = [];
  for (const [path, label] of catalogs) {
    if (!files.has(path)) continue;
    const data = json(files, path);
    if (!Array.isArray(data.plugins) || data.plugins.length > 512) invalid('市场目录应包含至多 512 个插件');
    const base = object(data.metadata) ? string(data.metadata.pluginRoot) : null;
    for (const plugin of data.plugins) {
      if (!object(plugin) || typeof plugin.name !== 'string' || !validName.test(plugin.name)) invalid('无效的市场条目名称');
      const kind = path === 'marketplace.json' && object(plugin.source) && plugin.source.source === 'local' ? 'codex' : label;
      const entry: Choice = {
        entry: kind + ':' + plugin.name, title: plugin.name, description: (string(plugin.description) ?? '').slice(0, 1024),
        version: (string(plugin.version) ?? '').slice(0, 128),
        ecosystem: kind === 'claude' ? 'claude-marketplace' : 'codex-marketplace', plugin,
      };
      const value = plugin.source;
      const source = object(value) && value.source === 'local' ? value.path : value;
      if (typeof source !== 'string' || plugin.headersHelper || plugin.headers) {
        const refused = object(value) && value.source === 'command' || !!plugin.headersHelper || !!plugin.headers;
        entry.level = refused ? 'refused' : 'unsupported';
        entry.reason = refused ? '拒绝执行安装命令或转发下载凭据' : '外部来源需由管理员单独固定版本和归档摘要';
      } else {
        try {
          entry.dir = marketDirectory(source, base);
          if (entry.dir && ![...files.keys()].some(p => p.startsWith(entry.dir + '/')) || files.size === 1 && path === 'marketplace.json') {
            entry.level = 'unsupported';
            entry.reason = '未随目录附带插件文件，请导入完整归档';
          }
        } catch { entry.level = 'refused'; entry.reason = '拒绝市场目录以外的路径'; }
      }
      choices.push(entry);
    }
  }
  return choices;
}

function registryChoices(files: Files) {
  if (!files.has('server.json')) return [];
  const data = json(files, 'server.json');
  const list = data.servers ?? [data];
  if (!Array.isArray(list) || list.length > 512) invalid('请提供 MCP Registry server.json 或单页服务器清单');
  return list.map((item): Choice => {
    if (!object(item)) invalid('无效的 MCP Registry 条目');
    const server = object(item.server) ? item.server : item;
    if (typeof server.name !== 'string' || typeof server.version !== 'string' || !server.version || server.version.length > 128 ||
        !/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9_.-]+$/.test(server.name) || server.name.length > 255) {
      invalid('Registry 条目缺少有效的命名空间、名称或版本');
    }
    const meta = object(item._meta) && item._meta['io.modelcontextprotocol.registry/official'];
    const retired = object(meta) && meta.status !== undefined && meta.status !== 'active';
    return {
      entry: 'registry:' + server.name + '@' + server.version, title: (string(server.title) || server.name).slice(0, 180),
      description: (string(server.description) ?? '').slice(0, 1024), version: server.version,
      ecosystem: 'mcp-registry', server, ...(retired && { level: 'refused', reason: '该条目已从上游目录移除或弃用' }),
    };
  });
}

function choices(files: Files) {
  const rows = [...marketChoices(files), ...registryChoices(files)];
  for (const path of files.keys()) {
    if (!/\/(?:SKILL|skill)\.md$/.test(path)) continue;
    const dir = path.slice(0, path.lastIndexOf('/'));
    if (selector.safeParse('skill:' + dir).success) rows.push({
      entry: 'skill:' + dir, title: dir.split('/').at(-1)!, description: '', version: '', dir, ecosystem: 'agent-skill',
    });
  }
  if (rows.length > 2000) throw tooLarge();
  if (new Set(rows.map(row => row.entry)).size !== rows.length) invalid('目录包含重复的组件或版本');
  return rows;
}

export function listEntries(files: Files, sha256: string) {
  return choices(files).map(({ entry, title, version, description, ecosystem, level, reason }) => ({
    id: digest(sha256 + '/' + entry), title, version, description, ecosystem, entry, sha256, level, reason,
  }));
}

export function select(files: Files, selection?: string) {
  if (!selection && (!files.has('server.json') || [claude, codex, 'plugin.json', 'SKILL.md'].some(p => files.has(p)))) {
    if (catalogs.some(([path]) => files.has(path)) && ![claude, codex, 'plugin.json', 'SKILL.md'].some(p => files.has(p))) many();
    return { files: new Map(files) };
  }
  const all = choices(files);
  const candidates = selection ? all.filter(row => row.entry === selection) : all.filter(row => !!row.server);
  if (candidates.length > 1) many();
  const row = candidates[0];
  if (!row || row.level) invalid(row?.reason ?? '未找到所选目录条目');
  const selected = row.server ? new Map([['server.json', Buffer.from(JSON.stringify(row.server))]]) : scope(files, row.dir!);
  // Compare resolved directories, not raw source strings. Independent skills
  // discovered in the same archive do not make a plugin directory shared.
  const shared = row.ecosystem === 'claude-marketplace' && all.some(other =>
    other !== row && !other.level && other.ecosystem === row.ecosystem && other.dir === row.dir);
  return { files: selected, row, shared };
}
