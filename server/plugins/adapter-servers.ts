import { credentialField as credential, hasUrlCredentials } from './credential-fields.js';
import { hasLiteralCredential } from '../platform/execution/credentials.js';
import { component, invalid, json, object, string, strings, type Files, type Fields } from './adapter-input.js';
import type { ConfigField, LocalServer, NormalizedPackage, Value } from './model.js';

export const mcpSchema = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json';

const variable = /^(?:(Bearer) )?\$\{(?:user_config\.)?([a-zA-Z_]\w{0,127})(?::-([^}]*))?\}$/u;
const reservedHeader = /^(?:host|cookie|set-cookie|connection|content-length|content-type|upgrade|transfer-encoding|proxy-.*|forwarded|x-forwarded-.*|mcp-.*)$/iu;
const launcher = (command: string): LocalServer['launcher'] => {
  if (command.startsWith('./')) return 'bundled';
  if (command === 'node' || command === 'python' || command === 'npx' || command === 'uvx' || command === 'bun') return command;
  return 'unsupported';
};

export function inspectServers(files: Files, manifest: Fields, model: NormalizedPackage) {
  const claude = model.format === 'claude-plugin';
  const fields = new Map<string, ConfigField>();
  // A later auth binding may turn an ordinary field into a secret. Remember
  // defaults from every declaration because the original files are archived.
  const defaults = new Set<string>();
  const servers = new Map<string, { path: string; value: unknown }>();
  const report = (path: string, reason: string) => model.unsupported.push({ kind: 'mcp', path, reason });
  if (claude && object(manifest.userConfig)) {
    for (const [key, field] of Object.entries(manifest.userConfig)) {
      if (!object(field)) continue;
      const sensitive = field.sensitive === true || credential.test(key);
      if (field.default != null && field.default !== '') defaults.add(key);
      fields.set(key, {
        key, label: string(field.title) ?? key, required: field.required === true, sensitive,
        default: sensitive ? null : string(field.default), used_in: [],
      });
    }
  }

  // Variable syntax is a binding request. It is never read from process.env.
  function bind(raw: string, location: string, secret = false): Value {
    const match = claude && variable.exec(raw);
    if (!match) {
      if (secret) invalid('禁止在插件配置中写入凭据，请在授权时绑定密钥');
      if (claude && raw.includes('${')) invalid('不支持嵌套或拼接的配置变量');
      return { literal: raw };
    }
    const [, scheme, key, fallback] = match;
    if (fallback) defaults.add(key);
    const field = fields.get(key) ?? { key, label: key, required: fallback === undefined, sensitive: credential.test(key), default: fallback ?? null, used_in: [] };
    if (secret || field.sensitive) {
      field.sensitive = true;
      field.default = null;
      field.required = true;
    }
    field.used_in.push(location);
    fields.set(key, field);
    return { config: key, ...(scheme ? { scheme: 'Bearer' as const } : {}) };
  }

  function add(path: string, data: Fields) {
    const table = data.mcpServers ?? data;
    if (!object(table)) invalid('mcpServers 必须是对象');
    for (const [name, value] of Object.entries(table)) {
      if (name === '$schema') continue;
      if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/u.test(name)) invalid('无效的 MCP 服务器名称');
      servers.set(name, { value, path });
    }
    if (servers.size > 128) invalid('MCP 服务器数量超过限制');
  }
  if (!claude && files.has('mcp.json')) {
    const data = json(files, 'mcp.json');
    if (data.$schema !== mcpSchema || !object(data.mcpServers) || Object.keys(data).some(k => !['$schema','mcpServers'].includes(k))) {
      invalid('不符合 Agent Plugins 1.0.0 的 mcp.json');
    }
    add('mcp.json', data);
  }
  if (claude) {
    if (files.has('.mcp.json')) add('.mcp.json', json(files, '.mcp.json'));
    const sources = Array.isArray(manifest.mcpServers) ? manifest.mcpServers : [manifest.mcpServers];
    if (sources.length > 32) invalid('MCP 清单数量超过限制');
    for (const source of sources) {
      if (object(source)) add('.claude-plugin/plugin.json', source);
      else if (typeof source === 'string') {
        if (/\.(?:mcpb|dxt)(?:$|\?)/iu.test(source) || /^https?:/iu.test(source)) report('.claude-plugin/plugin.json', 'bundle_not_supported');
        else {
          const path = component(source);
          add(path, json(files, path));
        }
      }
    }
  }

  for (const [name, { value, path }] of [...servers].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const location = path + '#' + name;
    if (!object(value)) { report(location, 'invalid_server'); continue; }
    if ('headersHelper' in value) { report(location, 'headers_helper_not_supported'); continue; }
    if ('oauth' in value) { report(location, 'auth_oauth_not_supported'); continue; }
    if (value.type === 'stdio' || (claude && value.type === undefined && value.command)) {
      const command = string(value.command);
      if (!command) { report(location, 'invalid_server'); continue; }
      const env = object(value.env) ? value.env : {};
      const local = (raw: string, sensitive = false) => bind(raw.replace(/\$\{PLUGIN_(ROOT|DATA)\}/gu,
        (_, key) => key === 'ROOT' ? '/plugin' : '/plugin-data'), location, sensitive);
      const args = strings(value.args).map(arg => local(arg));
      for (const [i, arg] of args.entries()) {
        if (!('literal' in arg) || !arg.literal) continue;
        const previous = args[i - 1];
        if (hasLiteralCredential(arg.literal) || (previous && 'literal' in previous &&
          /^--?(?:api[-_]?key|authorization|(?:access[-_]?|refresh[-_]?)?token|password|secret|client[-_]?secret)$/iu.test(previous.literal))) {
          invalid('禁止在本地 MCP 参数中写入凭据');
        }
      }
      const entry: LocalServer = {
        name, transport: 'stdio', command, launcher: launcher(command), args,
        env: Object.fromEntries(Object.entries(env).map(([k,v]) => [k, local(string(v) ?? '', credential.test(k))])),
        cwd: string(value.cwd),
      };
      model.tool_servers.push(entry);
      report(location, entry.launcher === 'unsupported' ? 'launcher_not_supported' : 'requires_runner');
      continue;
    }
    if (value.type !== 'streamable-http' && !(claude && value.type === 'http')) {
      report(location, 'transport_not_supported'); continue;
    }
    if (typeof value.url !== 'string' || value.url.length > 2048 || (value.headers !== undefined && !object(value.headers))) {
      report(location, 'invalid_server'); continue;
    }
    if (!claude && Object.keys(value).some(k => !['type','url','headers'].includes(k))) {
      report(location, 'invalid_server'); continue;
    }
    const url = bind(value.url, location + '.url');
    if ('literal' in url) {
      if (!URL.canParse(url.literal)) { report(location, 'invalid_server'); continue; }
      const parsed = new URL(url.literal);
      if (hasUrlCredentials(parsed)) {
        invalid('禁止在 MCP URL 中写入凭据');
      }
      if (parsed.hash || parsed.protocol !== 'https:') { report(location, 'transport_not_supported'); continue; }
    }
    const headers = new Map<string, Value>();
    for (const [key, raw] of Object.entries(value.headers ?? {})) {
      if (typeof raw !== 'string' || raw.length > 4096 || /[\r\n]/u.test(raw) || !/^[a-zA-Z][\w-]{0,63}$/u.test(key)
          || reservedHeader.test(key) || [...headers.keys()].some(k => k.toLowerCase() === key.toLowerCase())) invalid('无效、保留或重复的 MCP 请求头');
      headers.set(key, bind(raw, location + '.' + key, credential.test(key)));
      if (headers.size > 32) invalid('MCP 请求头数量超过限制');
    }
    model.tool_servers.push({ name, transport: 'streamable-http', url, headers: Object.fromEntries(headers) });
  }
  model.config_fields = [...fields.values()];
  if (model.config_fields.some(f => f.sensitive && defaults.has(f.key))) invalid('密钥变量不能提供默认值');
  if (model.config_fields.some(f => f.sensitive && f.used_in.some(path => path.endsWith('.url')))) invalid('不允许在 URL 中使用密钥变量');
}
