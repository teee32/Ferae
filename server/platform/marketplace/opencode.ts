import { parse, visit, type ParseError } from 'jsonc-parser';
import { invalid, object, readText, type Fields, type Files } from '../../plugins/adapter-input.js';
import { credentialField } from '../../plugins/credential-fields.js';
import { hasLiteralCredential } from '../execution/credentials.js';

export const openCodePaths = ['opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc'];
const secret = () => invalid('OpenCode 配置或注释中含疑似凭据，请移除并在 Ferae 中另行授权');
const name = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/;
const placeholder = /^(Bearer )?\{env:([A-Za-z_]\w{0,127})\}$/;

// OpenCode uses this parser for both extensions. Validate decoded keys,
// comments and nesting before materializing an object. Never substitute
// environment variables or file contents as the upstream loader does.
export function readOpenCode(files: Files, path: string) {
  const text = readText(files, path);
  const options = { allowTrailingComma: true };
  const scopes: Set<string>[] = [];
  let nodes = 0;
  function count() { if (++nodes > 32768) invalid('OpenCode 配置项过多'); }
  function enter() {
    count();
    if (scopes.length >= 32) invalid('OpenCode 配置嵌套过深');
    scopes.push(new Set());
  }
  function leave() { scopes.pop(); }
  const bad = () => invalid('OpenCode 配置应为有效的 JSON 或 JSONC 对象');
  visit(text, {
    onError: bad, onObjectBegin: enter, onObjectEnd: leave, onArrayBegin: enter, onArrayEnd: leave,
    onObjectProperty(key) {
      const seen = scopes.at(-1)!;
      const normalized = key.normalize('NFC').toLowerCase();
      if (key.length > 256 || seen.has(normalized) || ['__proto__', 'constructor', 'prototype', '<<'].includes(normalized) ||
          /[\p{Cc}\p{Cs}]|\{(?:env|file):/u.test(key)) invalid('OpenCode 配置含重复、动态或不安全的键');
      if (hasLiteralCredential(key)) secret();
      seen.add(normalized);
    },
    onComment(offset, length) {
      const value = text.slice(offset, offset + length);
      if (hasLiteralCredential(value) || /\\[ux][a-f0-9]{2}/iu.test(value)) secret();
    },
    onLiteralValue(value: unknown) {
      count();
      if (typeof value === 'number' && !Number.isFinite(value)) bad();
      if (typeof value !== 'string') return;
      if (/[\0\p{Cs}]/u.test(value)) bad();
      if (hasLiteralCredential(value)) secret();
      if (value.includes('{file:')) invalid('不会读取 OpenCode 文件引用，请先移除 {file:…}');
    },
  }, options);
  const errors: ParseError[] = [];
  const config: unknown = parse(text, errors, options);
  if (errors.length || !object(config)) invalid('OpenCode 配置必须为对象');
  return config;
}

function remote(row: Fields, skip: (why: string) => void) {
  if (row.identity !== undefined || row.oauth !== undefined && row.oauth !== false) {
    return skip('不能导入身份或交互式 OAuth，请另行配置受支持的固定认证头');
  }
  if (typeof row.url !== 'string' || !/^https:\/\//i.test(row.url) || /[{}\\\s#]/.test(row.url) ||
      !URL.canParse(row.url)) return skip('需提供静态 HTTPS 地址，不支持地址变量');
  if (row.headers !== undefined && !object(row.headers)) invalid('OpenCode MCP 请求头必须为对象');
  const headers: Record<string, string> = Object.create(null);
  let bound = false;
  for (const [key, value] of Object.entries(row.headers ?? {})) {
    if (typeof value !== 'string') invalid('OpenCode MCP 请求头必须为字符串');
    const variable = placeholder.exec(value);
    if (variable && /^(authorization|x-api-key)$/i.test(key) && !bound && (!variable[1] || /^authorization$/i.test(key))) {
      bound = true;
      headers[key] = (variable[1] ?? '') + '${' + variable[2] + '}';
    } else if (/^x-[a-z0-9_-]{1,60}$/i.test(key) && !/^x-forwarded-/i.test(key) &&
        !credentialField.test(key) && /^[ -~]{1,4096}$/.test(value) && !/[{}]/.test(value)) {
      headers[key] = value;
    } else return skip('请求头需为静态 X- 头，凭据仅支持单个 Authorization 或 x-api-key 的 {env:NAME} 占位符');
  }
  return { type: 'http', url: row.url, headers };
}

function local(row: Fields, files: Files, keep: Set<string>, skip: (why: string) => void) {
  if (row.cwd !== undefined && row.cwd !== '.' && row.cwd !== './' ||
      row.env !== undefined || row.environment !== undefined && (!object(row.environment) || Object.keys(row.environment).length)) {
    return skip('不继承工作区目录或进程环境，请提供无需额外环境的包内入口');
  }
  if (!Array.isArray(row.command) || !row.command.every(c => typeof c === 'string') ||
      row.command.some(c => /[{}]/.test(c))) return skip('需要不含变量的本地命令数组');
  const [command, entry, ...args] = row.command;
  const file = entry?.replace(/^\.\//, '');
  const extension = command === 'node' ? /\.[cm]?js$/ : ['python', 'python3'].includes(command) ? /\.py$/ :
    command === 'sh' ? /\.sh$/ : undefined;
  if (!extension || !file || !extension.test(file) || !/^(?:\w[\w.-]*\/)*\w[\w.-]*$/.test(file) ||
      !files.get(file)?.length) return skip('需要随包提供单文件入口，不能运行 npx、uvx 或任意宿主命令');
  if (hasLiteralCredential(readText(files, file))) secret();
  keep.add(file);
  return { type: 'stdio', command, args: [entry, ...args] };
}

export function openCodeServers(config: Fields, files: Files, notes: string[]) {
  const keep = new Set<string>();
  const servers: Fields = Object.create(null);
  if (config.plugin || config.plugins || [...files.keys()].some(path => /^\.opencode\/plugins?\//.test(path))) {
    notes.push('不载入 OpenCode 宿主插件或 npm 生命周期脚本');
  }
  if (Object.keys(config).some(key => !['$schema', 'name', 'mcp', 'plugin', 'plugins'].includes(key))) {
    notes.push('仅导入 MCP 声明，不迁移宿主权限、提供方、引用或其他配置');
  }
  if (config.mcp !== undefined && !object(config.mcp)) invalid('OpenCode mcp 必须为对象');
  const mcp: Fields = config.mcp ?? {};
  // In a legacy file even "servers" can name a server. Never merge two
  // generations or accept a same-name override without explicit review.
  const hasServerMap = 'servers' in mcp && !(object(mcp.servers) && (mcp.servers.type === 'local' || mcp.servers.type === 'remote'));
  if (hasServerMap && (Object.keys(mcp).some(key => !['servers', 'timeout'].includes(key)) ||
      object(mcp.timeout) && 'type' in mcp.timeout)) invalid('请勿混合 OpenCode 两代 MCP 目录');
  const rows = hasServerMap ? mcp.servers : mcp;
  if (!object(rows) || Object.keys(rows).length > 128) invalid('OpenCode 服务器目录必须是至多 128 项的对象');
  if (hasServerMap && mcp.timeout !== undefined) notes.push('全局超时需在 Ferae 授权时另行配置');
  const common = ['type', 'disabled', 'enabled', 'protocol', 'timeout', 'pool', 'codemode'];
  let defaultOAuth = false;
  for (const [id, row] of Object.entries(rows)) {
    if (!object(row)) invalid('OpenCode MCP 服务器必须是对象');
    // Also reject recognized adjacent credentials in disabled or unsupported launchers.
    if (Array.isArray(row.command) && row.command.some(c => typeof c === 'string' &&
        c.startsWith('-') && credentialField.test(c.split(/[=\s]/, 1)[0]))) secret();
    if (!name.test(id) || id === 'mcpServers') { notes.push('跳过名称无效或与保留字冲突的 OpenCode 服务'); continue; }
    const skip = (reason: string) => { notes.push(id + ' 已跳过。' + reason); };
    if (['disabled', 'enabled'].some(key => key in row && typeof row[key] !== 'boolean') ||
        'disabled' in row && 'enabled' in row) invalid('OpenCode 启停开关无效或相互冲突');
    if (row.disabled === true || row.enabled === false) { skip('上游配置已禁用'); continue; }
    if (row.protocol !== undefined && row.protocol !== 'auto') { skip('不能保证固定协议版本'); continue; }
    if (row.timeout !== undefined) notes.push(id + ' 的超时需在 Ferae 授权时另行配置');
    if (row.pool !== undefined || row.codemode !== undefined) notes.push('不复用共享连接或 OpenCode 代码执行模式');
    const fields = row.type === 'remote' ? ['url', 'headers', 'oauth', 'identity'] : ['command', 'cwd', 'environment', 'env'];
    if (Object.keys(row).some(k => !common.includes(k) && !fields.includes(k))) {
      skip('存在不支持的字段，请单独提供声明式服务器配置'); continue;
    }
    const entry = row.type === 'local' ? local(row, files, keep, skip) :
      row.type === 'remote' ? remote(row, skip) : skip('需明确指定 local 或 remote 类型');
    if (entry) {
      servers[id] = entry;
      if (row.type === 'remote' && row.oauth === undefined) defaultOAuth = true;
    }
  }
  if (defaultOAuth) notes.unshift('OpenCode 默认支持 OAuth。Ferae 不会自动登录，仅可匿名访问或另行绑定受支持的认证头');
  if (!Object.keys(servers).length) notes.unshift('没有可导入的 OpenCode MCP 服务，请检查启停状态、认证与执行环境');
  return { servers, keep };
}
