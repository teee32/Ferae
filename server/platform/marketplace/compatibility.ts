import type { Installation, Package } from '../../plugins/store.js';
import { bindingHeaders } from '../../plugins/binding-headers.js';
import { canonicalJson, digest } from '../../research/text.js';
import { resolvedByPlan } from '../execution/schema.js';
import { mappedPortableName } from './convert.js';
import type { ImportInfo } from './normalize.js';

export const levels = ['direct', 'converted', 'configuration', 'environment', 'partial', 'unsupported', 'refused'] as const;
type Previous = Pick<Installation, 'digest' | 'permissions' | 'model' | 'files'>;

function permissions({ model, files, digest: packageHash }: Previous | Package,
  grants?: Installation['permissions'], issues?: Set<string>, workerProblem?: string) {
  const items: string[] = [];
  for (const skill of model.skills) if (!grants || grants.skills?.includes(skill.name)) items.push('skill ' + skill.name);
  for (const s of model.tool_servers) {
    if (s.transport !== 'streamable-http' || (grants && !Object.hasOwn(grants.servers ?? {}, s.name))) continue;
    const dynamic = Object.entries(s.headers).find(([name, value]) =>
      'config' in value && /^(authorization|x-api-key)$/iu.test(name))?.[0];
    const headers = bindingHeaders(s, grants ? grants.servers?.[s.name]?.auth?.header : dynamic);
    if (!('literal' in s.url)) {
      issues?.add(s.name + ' 使用动态地址，请提供固定 HTTPS 端点');
      continue;
    }
    if (!headers.ok) {
      issues?.add(s.name + ' 无法启用。' + headers.reason);
      continue;
    }
    // A path or header change on the same origin may redirect sensitive input.
    // Hash the binding, not the grant or its credential, and show the origin.
    const binding = digest(canonicalJson([s.url, s.headers]));
    items.push('https ' + s.name + ' ' + new URL(s.url.literal).origin + ' ' + binding);
    if (dynamic) items.push('credential ' + s.name + ' ' + dynamic.toLowerCase());
  }
  for (const tool of model.execution?.tools ?? []) {
    if (grants && !grants.execution?.tools.includes(tool.name)) continue;
    // The runner can import helper modules from the entire read-only package.
    // A fixed entry point alone does not pin those bytes or the tool's limits.
    items.push([tool.stdio ? 'stdio' : 'execute', tool.name, tool.runtime, tool.entry,
      digest(canonicalJson([packageHash, tool]))].join(' '));
  }
  const domain = model.domain;
  if (domain && (!grants || grants.domain)) {
    items.push('domain');
    if (workerProblem) issues?.add(workerProblem);
    else if (domain.frontend?.endsWith('.js') && (!grants || grants.frontend)) {
      items.push('frontend ' + files.find(f => f.path === domain.frontend)?.sha256);
      for (const mime of domain.inputs) items.push('read ' + mime);
      for (const mime of domain.outputs) items.push('write ' + mime);
      for (const item of domain.tools) if (!grants || grants.frontend?.tools.includes(item.name)) items.push('tool ' + item.name);
    }
  }
  return [...new Set(items)].sort();
}

const hints = new Map(Object.entries({
  hooks_not_supported: '钩子不会执行，请改用显式工具',
  agents_not_supported: '独立 Agent 定义请用任务组配置',
  requires_runner: '脚本需要显式声明离线执行工具及依赖',
  dependency_missing: '插件依赖需要单独审核和安装',
  auth_oauth_not_supported: '不支持交互式 OAuth，请使用支持固定认证头的端点',
  headers_helper_not_supported: '不会执行获取认证头的命令',
  transport_not_supported: '请配置固定 HTTPS Streamable HTTP 端点',
  stdio_requires_bundled_entry: '请离线打包入口和依赖，不能在线执行 npx 或 uvx',
  invalid_skill: '请核对技能名称、目录、说明和前置元数据',
  host_code_not_supported: '需要改造为明确授权的受限工具',
  shell_disabled: '技能中的命令替换已禁用',
  skill_expects_shell: '技能依赖宿主 Shell，请将命令改为显式工具',
  skill_outside_scan_path: '检测到非约定目录的技能，请单独选择其 SKILL.md',
  launcher_not_supported: '请使用受支持的包内程序，不运行任意宿主命令',
  skill_expects_subagents: '此技能的子任务需手动建立任务组',
}));

export function compatibility(pkg: Package, info: ImportInfo, previous?: Previous, workerProblem?: string) {
  const { model } = pkg;
  const issues = new Set(info.diagnostics);
  const executables = model.execution?.tools ?? [];
  for (const issue of model.unsupported) {
    if (resolvedByPlan(issue, model.execution)) continue;
    issues.add(hints.get(issue.reason) ?? issue.reason);
  }
  for (const issue of [...model.diagnostics.filter(item => item.level !== 'info'), ...model.execution?.diagnostics ?? []]) {
    issues.add(hints.get(issue.code) ?? issue.code);
  }
  if (model.domain?.frontend?.endsWith('.html')) issues.add('独立 HTML 仅供开发宿主使用，正式挂载请提供 Worker 入口');
  if (model.domain?.capabilities.some(c => c.required)) issues.add('包含 Reading 前端未提供的必需宿主能力');
  if (model.requested_hosts.length) issues.add('插件脚本不允许联网，请改用固定 HTTPS MCP');
  const requested = permissions(pkg, undefined, issues, workerProblem);
  const prior = new Set(previous && permissions(previous, previous.permissions));
  const remote = requested.some(item => item.startsWith('https '));
  const partial = [...issues].some(note => note !== mappedPortableName);
  const level = !requested.length ? 'unsupported' : partial ? 'partial' : executables.length ? 'environment'
    : remote || model.config_fields.length ? 'configuration' : info.converted ? 'converted' : 'direct';
  for (const skill of model.skills) {
    const key = 'skill ' + skill.name;
    if (!prior.has(key)) continue;
    const old = previous?.model.skills.find(s => s.name === skill.name)?.invocation;
    if (old && old !== 'both' && old !== skill.invocation) {
      prior.delete(key);
      issues.add('技能 ' + skill.name + ' 新增' + (old === 'user' ? '模型调用' : '用户手动调用') + '权限');
    }
  }
  if (executables.length) issues.add('需要授权离线沙箱和具体工具。程序与依赖仅在执行前准备');
  if (remote) issues.add('请配置允许的 HTTPS 来源，单独发现并审核可调用工具');
  if (level === 'unsupported') issues.add('没有可以启用的组件');
  return { ecosystem: info.ecosystem, converted: info.converted, level, permissions: requested,
    added: requested.filter(item => !prior.has(item)), diagnostics: [...issues] };
}
