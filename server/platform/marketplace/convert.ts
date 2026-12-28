import { z } from 'zod';
import { component, invalid, json, object, string, type Fields, type Files } from '../../plugins/adapter-input.js';
import { mcpSchema } from '../../plugins/adapter-servers.js';
import { pluginSchema } from '../../plugins/adapters.js';
import { supportedExtension } from '../../plugins/extensions.js';
import { credentialField, hasUrlCredentials } from '../../plugins/credential-fields.js';
import { digest } from '../../research/text.js';
import { catalogs, marketDirectory } from './entries.js';
import { openCodePaths, openCodeServers, readOpenCode } from './opencode.js';

export const claude = '.claude-plugin/plugin.json';
export const codex = '.codex-plugin/plugin.json';
export const mappedPortableName = '含点名称已映射为稳定的本地标识符';
export const agent11 = 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json';
const server11 = 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json';
type Tree = Map<string, Buffer>;
const variable = /^(?:Bearer )?(?:\$\{(?:user_config\.)?[A-Za-z_]\w*\}|\{env:[A-Za-z_]\w*\})$/;
const encoded = (value: unknown) => Buffer.from(JSON.stringify(value));
function slug(name: string, suffix = 10) {
  const clean = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, Math.min(51, 63 - suffix)).replace(/^-|-$/g, '');
  return (clean || 'plugin') + '-' + digest(name).slice(0, suffix);
}

// Reject known literal credentials even in disabled configurations (e.g.
// OAuth). Never inspect or expand process.env, never attempt authentication.
function rejectCredentials(value: unknown, sensitive = false) {
  if (!object(value) && !Array.isArray(value)) return;
  if (object(value) && (sensitive || value.isSecret || value.sensitive || typeof value.name === 'string' && credentialField.test(value.name))) {
    for (const field of [value.value, value.default]) {
      if (field != null && field !== '' && !(typeof field === 'string' && variable.test(field))) {
        invalid('配置项包含明文凭据，请移除默认值');
      }
    }
  }
  for (const [key, item] of Object.entries(value)) {
    const field = credentialField.test(key) || (Array.isArray(value) && sensitive);
    if (typeof item === 'string' && item && (
      field && !variable.test(item) ||
      /^(?:https?|s?ftp):\/\//i.test(item) && URL.canParse(item) && hasUrlCredentials(new URL(item))
    )) invalid('插件清单包含明文凭据，请先移除并使用密钥授权');
    rejectCredentials(item, field);
  }
}

const descriptors = [claude, codex, '.app.json', '.mcp.json', ...catalogs.map(([path]) => path)];

export function guard(files: Files) {
  // Guard the retained inventory, including disabled companions. A catalog
  // scoped to a child folder has already discarded its unrelated siblings.
  const checked = new Set<string>();
  function companion(root: string, declaration: unknown, required = false) {
    for (const linked of Array.isArray(declaration) ? declaration : [declaration]) {
      if (typeof linked !== 'string' || (!required && !linked.startsWith('./'))) continue;
      const name = root + component(linked);
      if (checked.has(name) || (!required && !files.has(name))) continue;
      checked.add(name);
      rejectCredentials(json(files, name));
    }
  }
  for (const path of files.keys()) {
    if (/(?:^|\/)(?:\.env(?:\.local|\.production|\.development)?|\.pypirc|\.netrc|id_(?:rsa|ed25519)|[^/]*\.key)$/i.test(path)) {
      invalid('插件中含私有配置或密钥文件，请先移除');
    }
    if (/(?:^|\/)opencode\.jsonc?$/i.test(path)) invalid('OpenCode 配置需单独导入，请移除重复配置或其他格式入口');
    const descriptor = descriptors.find(name => path === name || path.endsWith('/' + name));
    if (!descriptor && !['plugin.json', 'mcp.json', 'server.json'].includes(path)) continue;
    const parsed = json(files, path);
    rejectCredentials(parsed);
    if (descriptor === claude || descriptor === codex) {
      const root = path.slice(0, -descriptor.length);
      companion(root, parsed.mcpServers, !root);
      if (descriptor === codex) companion(root, parsed.apps);
    } else if (descriptor && Array.isArray(parsed.plugins) && catalogs.some(([name]) => name === descriptor)) {
      const root = path.slice(0, -descriptor.length);
      const base = object(parsed.metadata) ? string(parsed.metadata.pluginRoot) : null;
      for (const entry of parsed.plugins) {
        if (!object(entry) || (!entry.mcpServers && !entry.apps)) continue;
        const source = object(entry.source) && entry.source.source === 'local' ? entry.source.path : entry.source;
        if (typeof source !== 'string') continue;
        // Ineligible entries may coexist with the selected one. Never follow
        // their external or out-of-package references.
        let folder: string;
        try { folder = marketDirectory(source, base); } catch { continue; }
        const prefix = root + (folder ? folder + '/' : '');
        companion(prefix, entry.mcpServers);
        companion(prefix, entry.apps);
      }
    }
  }
}

const strings = z.record(z.string(), z.string());
const extensions = z.record(z.string(), z.record(z.string(), z.unknown())).optional();
const transport = (type: 'streamable-http' | 'sse') => z.strictObject({
  type: z.literal(type), url: z.string().min(1), headers: strings.optional(), extensions,
});
const server = z.union([transport('streamable-http'), transport('sse'), z.strictObject({
  type: z.literal('stdio'), command: z.string().min(1), args: z.array(z.string()).optional(),
  env: strings.refine(v => !('PLUGIN_ROOT' in v || 'PLUGIN_DATA' in v)).optional(),
  cwd: z.string().optional(), extensions,
})]);

/** Agent Plugins 1.1 section 8.1 treats unknown namespaces as opaque.
 * Report a bounded list of names, without interpreting or echoing values. */
export function portableExtensionNote(manifest: Fields) {
  if (!object(manifest.extensions)) return;
  const ignored = Object.keys(manifest.extensions).filter(key => !supportedExtension(key));
  if (!ignored.length) return;
  const names = ignored.slice(0, 4).filter(key =>
    key.length <= 96 && /^[\w-]+(?:\.[\w-]+)+$/.test(key) && !credentialField.test(key));
  return '已忽略未实现的 Agent Plugins 清单扩展，共 ' + ignored.length + ' 个' +
    (names.length ? '（' + names.join('、') + '）' : '');
}

/** Validate the new fields locally and present just the common subset to
 * the Agent Plugins 1.0 inspector. The stored files retain the exact upstream bytes. */
export function portable(files: Files, manifest: Fields, notes: string[]) {
  const result = new Map(files);
  const name = manifest.name;
  if (typeof name !== 'string' || name.length > 64 || !/^[a-z0-9]/.test(name) || /[^a-z0-9.-]|[.-]$|--|[.][.]/.test(name)) {
    invalid('Agent Plugins 名称无效');
  }
  const shared: Fields = { $schema: pluginSchema, name: name.includes('.') ? slug(name, 24) : name };
  if (shared.name !== name) notes.push(mappedPortableName);
  if (manifest.$schema === pluginSchema) {
    // 1.0.0 permits dots too. Keep every other field for strict v1 validation.
    result.set('plugin.json', encoded({ ...manifest, name: shared.name }));
    return result;
  }
  for (const [key, value] of Object.entries(manifest)) {
    if (['$schema', 'name'].includes(key)) continue;
    if (['displayName', 'privacyPolicyUrl', 'termsOfServiceUrl'].includes(key)) {
      if (typeof value !== 'string') invalid('Agent Plugins 元数据必须为文本');
    } else if (['version','description','author','homepage','repository','license','keywords','extensions'].includes(key)) {
      shared[key] = value;
    } else notes.push('已忽略未知的 Agent Plugins 字段 ' + key.slice(0, 64));
  }
  result.set('plugin.json', encoded(shared));
  const extensionNote = portableExtensionNote(manifest);
  if (extensionNote) notes.unshift(extensionNote);
  if (files.has('hooks.json')) notes.push('不执行 Agent Plugins hooks.json');
  if (files.has('mcp.json')) {
    const mcp = json(files, 'mcp.json');
    if (mcp.$schema !== server11 || !object(mcp.mcpServers) || Object.keys(mcp).some(key => !['$schema','mcpServers'].includes(key))) {
      notes.push('MCP 清单版本不匹配或结构无效，已停用该组件');
      result.delete('mcp.json');
    } else {
      const servers: Fields = Object.create(null);
      for (const [id, value] of Object.entries(mcp.mcpServers)) {
        const parsed = server.safeParse(value);
        if (!parsed.success || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(id)) {
          notes.push('跳过无效的 MCP 服务器 ' + id.slice(0, 64));
          continue;
        }
        const { extensions, ...entry } = parsed.data;
        if (extensions && Object.keys(extensions).length) notes.push('已忽略 MCP 服务器扩展 ' + id);
        if (entry.type === 'stdio' && entry.cwd) {
          const path = entry.cwd.replace(/^\$\{PLUGIN_ROOT\}/, '.');
          if (path !== '.' && path !== './') component(path);
          entry.cwd = path;
        }
        servers[id] = entry;
      }
      result.set('mcp.json', encoded({ $schema: mcpSchema, mcpServers: servers }));
    }
  }
  return result;
}

function paths(value: unknown) {
  if (value === undefined) return [];
  const names = Array.isArray(value) ? value : [value];
  if (names.length > 64 || names.some(name => typeof name !== 'string')) invalid('非法的组件清单');
  return names as string[];
}

function restrict(files: Tree, key: 'skills' | 'commands', value: unknown) {
  const roots = paths(value).map(component);
  if (roots.some(root => ![...files.keys()].some(p => p === root || p.startsWith(root + '/')))) {
    invalid('归档不包含指定的 ' + key + ' 目录');
  }
  // A marketplace may package many plugins under "./". Do not let the
  // conventional default scan pick up a sibling skill or command.
  for (const path of files.keys()) {
    if (path.startsWith(key + '/') && !roots.some(root => path === root || path.startsWith(root + '/'))) files.delete(path);
  }
}

// A directory used as the source of several entries can contain another
// entry's default components. Limit discovery only when a specific subset
// was requested. Standalone manifests keep Claude's normal discovery rules.
function isolateSelection(files: Tree, manifest: Fields, notes: string[]) {
  const skipped = new Set<string>();
  const selected = [...paths(manifest.skills), ...paths(manifest.commands)].map(component);
  const servers = [manifest.mcpServers].flat();
  for (const path of files.keys()) {
    if (path === '.mcp.json' && !servers.includes('./.mcp.json')) {
      rejectCredentials(json(files, path));
      skipped.add(path);
      files.delete(path);
      continue;
    }
    // Only remove default entry points. Preserve explicit cross-directory
    // paths, license files, and local server scripts and dependencies.
    const key = /^skills\/[^/]+\/SKILL\.md$/.test(path) ? 'skills'
      : path.startsWith('commands/') && path.endsWith('.md') ? 'commands' : undefined;
    if (!key || key in manifest || selected.some(root => path === root || path.startsWith(root + '/'))) continue;
    skipped.add(key);
    files.delete(path);
  }
  if (!('commands' in manifest) && selected.some(root => root === 'commands' || root.startsWith('commands/'))) {
    manifest.commands = [];
  }
  if (skipped.size) notes.push('共享目录仅导入所选条目声明的组件，已忽略 ' + [...skipped].sort().join('、'));
}

export function fromMarketplace(files: Tree, entry: Fields, shared: boolean, notes: string[]) {
  const exists = files.has(claude);
  const manifest = exists ? json(files, claude) : { ...entry };
  if (entry.name !== manifest.name) invalid('市场条目与清单的名称不一致');
  const components = ['skills', 'commands', 'hooks', 'agents', 'themes', 'outputStyles'];
  if (exists && entry.strict === false && components.some(k => k in entry)) invalid('非严格条目与包内组件声明冲突');
  for (const key of ['skills','commands'] as const) {
    if (exists && entry[key] !== undefined) manifest[key] = [...paths(manifest[key]), ...paths(entry[key])];
    if (!exists && entry[key] !== undefined) restrict(files, key, entry[key]);
  }
  if (exists) {
    for (const key of components.slice(2)) if (key in entry) manifest[key] ??= entry[key];
  } else {
    if (shared && [...components, 'mcpServers'].some(k => k in entry)) isolateSelection(files, manifest, notes);
    for (const key of ['source','strict','headers','headersHelper']) delete manifest[key];
  }
  files.set(claude, encoded(manifest));
}

export function fromCodex(files: Tree, expected: string | null, notes: string[]) {
  const original = json(files, codex);
  if (expected && original.name !== expected) invalid('Codex 目录条目与清单名称不一致');
  if (original.apps || files.has('.app.json')) notes.push('不导入 Codex 应用或登录凭据');
  if (original.hooks || files.has('hooks.json')) notes.push('不执行 Codex 钩子');
  if (original.onboardingSkill) notes.push('不会自动启动引导技能');
  if (original.skills !== undefined) restrict(files, 'skills', original.skills);
  // Drop undeclared Claude resources when the Codex adapter is explicitly selected.
  const projected: Fields = { commands: [] };
  for (const key of ['name','description','version','author','homepage','license','repository','skills','mcpServers']) {
    if (original[key] !== undefined) projected[key] = original[key];
  }
  if (original.mcpServers !== undefined && original.mcpServers !== './.mcp.json') files.delete('.mcp.json');
  files.set(claude, encoded(projected));
}

export function fromRegistry(files: Tree, record: Fields, notes: string[]) {
  const name = slug(record.name as string);
  const servers: Fields = Object.create(null);
  if (Array.isArray(record.packages)) {
    for (const pkg of record.packages.slice(0, 16)) {
      if (object(pkg)) notes.push('需要单独提供离线执行包 ' + (string(pkg.identifier) ?? '').slice(0, 100) +
        '@' + (string(pkg.version) ?? '').slice(0, 64));
    }
  }
  if (Array.isArray(record.remotes)) {
    if (record.remotes.length > 32) invalid('Registry 端点过多');
    for (const [index, remote] of record.remotes.entries()) {
      if (!object(remote) || remote.type !== 'streamable-http' || typeof remote.url !== 'string' ||
          /[{}]/.test(remote.url) || remote.variables || remote.oauth) {
        notes.push('跳过动态地址、OAuth 或非 Streamable HTTP 端点');
        continue;
      }
      const headers: Fields = Object.create(null);
      let supported = true;
      if (remote.headers !== undefined) {
        if (!Array.isArray(remote.headers) || remote.headers.length > 16) invalid('Registry 请求头无效');
        for (const header of remote.headers) {
          if (!object(header) || typeof header.name !== 'string' || Object.hasOwn(headers, header.name)) invalid('无效的 Registry 请求头');
          if (header.isSecret || credentialField.test(header.name)) {
            if (header.default || header.value) invalid('Registry 不得携带凭据默认值');
            if (!/^(authorization|x-api-key)$/i.test(header.name)) supported = false;
            else headers[header.name] = '${REGISTRY_CREDENTIAL}';
          } else if (typeof header.value === 'string' && !/[{}]/.test(header.value)) headers[header.name] = header.value;
          else supported = false;
        }
      }
      if (!supported) { notes.push('需要配置不支持的动态请求头，该端点已跳过'); continue; }
      servers['remote-' + (index + 1)] = { type: 'http', url: remote.url, headers };
    }
  }
  files.set(claude, encoded({ name, version: record.version, description: record.description, mcpServers: servers }));
}

export function fromOpenCode(files: Tree, notes: string[]) {
  const path = openCodePaths.find(name => files.has(name))!;
  const original = readOpenCode(files, path);
  rejectCredentials(original);
  const description = 'OpenCode MCP · SHA-256 ' + digest(files.get(path)!);
  files.delete(path);
  guard(files);
  if ([...files.keys()].some(key => /^(?:\.claude-plugin(?:\/|$)|\.?mcp\.json$)/i.test(key))) {
    invalid('OpenCode 插件不应混入其他 MCP 或插件入口');
  }
  const { servers, keep } = openCodeServers(original, files, notes);
  const label = string(original.name) ?? Object.keys(servers).sort().join('-');
  // Retain the source digest, projected servers, reviewed single-file entries
  // and attribution. No raw settings, comments, host plugins or implicit skills.
  for (const key of files.keys()) {
    if (!keep.has(key) && !/^(?:LICEN[CS]E|NOTICE|COPYING)(?:-[\w-]+)?(?:\.(?:md|txt))?$/i.test(key)) files.delete(key);
  }
  files.set(claude, encoded({ name: slug('opencode-' + label), description, commands: [], mcpServers: servers }));
}
