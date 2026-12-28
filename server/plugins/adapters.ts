import { inspectExecution } from '../platform/execution/manifest.js';
import { resolvedByPlan } from '../platform/execution/schema.js';
import { inspectDomain } from './domain.js';
import { readExtension } from './extensions.js';
import { z } from 'zod';
import { component, frontmatter, invalid, json, object, readText, string, strings, type Fields, type Files } from './adapter-input.js';
import { inspectServers } from './adapter-servers.js';
import { formats, type NormalizedPackage, type SkillEntry } from './model.js';
import { stripShell } from './skill-text.js';

const pluginManifest = 'plugin.json';
const claudeManifest = '.claude-plugin/plugin.json';
export const pluginSchema = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
const slug = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u;
const optional = z.string().optional();
const agent = z.strictObject({
  $schema: z.literal(pluginSchema), name: z.string().regex(slug), version: optional, description: optional,
  author: z.strictObject({ name: optional, email: optional, url: optional }).optional(),
  homepage: optional, repository: optional, license: optional, keywords: z.array(z.string()).optional(),
  extensions: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
});
const recognized = new Set(['name', 'description', 'when_to_use', 'license', 'compatibility', 'metadata',
  'arguments', 'argument-hint', 'disable-model-invocation', 'user-invocable']);

function components(value: unknown): string[] {
  const list = typeof value === 'string' ? [value] : strings(value);
  if (list.length > 64) invalid('组件路径数量超过限制');
  return list.map(component);
}

function reportIgnored(model: NormalizedPackage, path: string) {
  const kind = path.split('/')[0];
  const reason = kind === 'hooks' ? 'hooks_not_supported'
    : kind === 'agents' ? 'agents_not_supported'
    : ['workflows', 'mods'].includes(kind) ? 'host_code_not_supported'
    : kind === 'bin' || /(^|\/)scripts\//u.test(path) ? 'requires_runner'
    : ['themes','monitors','channels','output-styles','settings.json','.lsp.json','lsp'].includes(kind) ? 'component_not_applicable'
    : null;
  if (reason) model.unsupported.push({ kind, path, reason });
}

function inspectSkills(files: Files, paths: string[], manifest: Fields, model: NormalizedPackage) {
  const claude = model.format === 'claude-plugin';
  const standalone = model.format === 'agent-skill';
  const roots = standalone ? [] : ['skills', ...components(manifest.skills)];
  const commands = !claude ? [] : manifest.commands === undefined ? ['commands'] : components(manifest.commands);
  const names = new Set<string>();
  for (const path of paths) {
    const command = commands.find(root => (path === root || path.startsWith(root + '/')) && path.endsWith('.md'));
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    if (!command && !/(^|\/)SKILL\.md$/u.test(path)) {
      if (path.startsWith('commands/') && path.endsWith('.md')) model.unsupported.push({ kind: 'command', path, reason: 'command_not_selected' });
      continue;
    }
    const valid = standalone ? path === 'SKILL.md' : roots.some(root =>
      (root !== 'skills' && dir === root) || (dir.startsWith(root + '/') && !dir.slice(root.length + 1).includes('/')));
    if (!command && !valid) {
      model.unsupported.push({ kind: 'skill', path, reason: 'skill_outside_scan_path' });
      continue;
    }
    const { fields, body } = frontmatter(readText(files, path));
    const basename = dir.split('/').at(-1)!;
    const name = command
      ? (path === command ? path.split('/').at(-1)! : path.slice(command.length + 1)).slice(0, -3).replaceAll('/', ':')
      : string(fields.name) ?? (claude ? basename : '');
    const description = string(fields.description)?.trim() ?? (claude ? body.trimStart().split('\n', 1)[0].trim() : '');
    if (['disable-model-invocation','user-invocable'].some(k => k in fields && typeof fields[k] !== 'boolean')) {
      invalid('技能调用方式必须使用布尔值');
    }
    const userOnly = !!command || fields['disable-model-invocation'] === true;
    const modelOnly = fields['user-invocable'] === false;
    const metadata = object(fields.metadata) ? fields.metadata : {};
    const validName = claude ? /^[a-zA-Z0-9_-]+(?::[a-zA-Z0-9_-]+)*$/u.test(name) && name.length <= 128
      : slug.test(name) && (standalone || name === basename);
    if (!validName || !description || !body.trim() || (userOnly && modelOnly) || (!claude && (
      description.length > 1024 || (string(fields.compatibility)?.length ?? 0) > 500 ||
      Object.values(metadata).some(value => typeof value !== 'string')))) {
      if (standalone) invalid('SKILL.md 缺少合法的 name、description、正文或元数据');
      model.unsupported.push({ kind: 'skill', path, reason: 'invalid_skill' });
      continue;
    }
    if (names.has(name)) invalid('技能或命令名称重复');
    names.add(name);
    const cleaned = stripShell(body);
    if (Buffer.byteLength(cleaned.text) > 1048576) invalid('替换后的技能正文超过 1 MiB');
    const prefix = dir ? dir + '/' : '';
    const related = paths.filter(p => p.startsWith(prefix));
    const ignored = Object.keys(fields).filter(k => !recognized.has(k)).sort();
    const args = typeof fields.arguments === 'string' ? fields.arguments.split(/[\s,]+/u) : strings(fields.arguments);
    const summary = stripShell([description, string(fields.when_to_use)].filter(Boolean).join('\n')).text;
    const skill: SkillEntry = {
      name, path, dir, body: cleaned.text, body_bytes: Buffer.byteLength(cleaned.text),
      description: summary.slice(0, 1024).replace(/[\uD800-\uDBFF]$/u, ''),
      invocation: userOnly ? 'user' : modelOnly ? 'model' : 'both',
      arguments: args.filter(k => /^[a-zA-Z_]\w*$/u.test(k)).slice(0, 32), argument_hint: string(fields['argument-hint']),
      license: string(fields.license), compatibility: string(fields.compatibility),
      metadata: Object.fromEntries(Object.entries(metadata).filter((p): p is [string,string] => typeof p[1] === 'string')),
      ignored_frontmatter: ignored, files: related.length, has_scripts: related.some(p => p.startsWith(prefix + 'scripts/')),
      shell_injections: cleaned.count,
      expects_shell: /\bBash\b/u.test(JSON.stringify(fields['allowed-tools'] ?? '')) || /\x60{3}(?:ba|z)?sh\b/iu.test(body),
      expects_subagents: /\b(?:sub-?agents?|Agent|Task)\b|子代理/u.test(body),
    };
    if ('hooks' in fields) model.unsupported.push({ kind: 'hooks', path, reason: 'hooks_not_supported' });
    if (skill.expects_shell) model.diagnostics.push({ level: 'warning', path, code: 'skill_expects_shell' });
    if (skill.expects_subagents) model.diagnostics.push({ level: 'warning', path, code: 'skill_expects_subagents' });
    if (ignored.length) model.diagnostics.push({ level: 'info', path, code: 'ignored_frontmatter' });
    if (cleaned.count) model.diagnostics.push({ level: 'warning', path, code: 'shell_disabled' });
    model.skills.push(skill);
  }
}

// The only adapter input is the hardened package tree. Do not follow paths on disk.
export function inspectPackage(files: Files, format?: string): NormalizedPackage {
  const paths = [...files.keys()].sort();
  const root = files.has(pluginManifest) && (!format || format === 'agent-plugin') ? json(files, pluginManifest) : {};
  const available = {
    'agent-plugin': root.$schema === pluginSchema,
    'claude-plugin': files.has(claudeManifest) || files.has('.mcp.json') || paths.some(p => /^(?:skills|commands)\//u.test(p)),
    'agent-skill': files.has('SKILL.md'),
  };
  const selected = formats.find(kind => (!format || format === kind) && available[kind]);
  if (!selected) invalid('找不到可用的插件清单或 SKILL.md');
  const manifest = selected === 'agent-plugin' ? root : selected === 'claude-plugin' && files.has(claudeManifest) ? json(files, claudeManifest) : {};
  if (selected === 'agent-plugin' && !agent.safeParse(manifest).success) invalid('不符合 Agent Plugins 1.0.0 的 plugin.json');
  const name = manifest.name ?? (selected === 'claude-plugin' && files.has(claudeManifest) ? '' : 'claude-plugin');
  if (typeof name !== 'string' || !slug.test(name)) invalid('插件名称必须是 1–64 位小写字母、数字或连字符');
  const author = manifest.author;
  const model: NormalizedPackage = {
    format: selected, spec_version: selected === 'agent-plugin' ? '1.0.0' : null,
    name, version: string(manifest.version), description: string(manifest.description) ?? '',
    author: object(author) && typeof author.name === 'string' ? {
      name: author.name, ...(typeof author.email === 'string' && { email: author.email }),
      ...(typeof author.url === 'string' && { url: author.url }),
    } : null,
    license: string(manifest.license), homepage: string(manifest.homepage), repository: string(manifest.repository),
    skills: [], tool_servers: [], config_fields: [], requested_hosts: [], unsupported: [], diagnostics: [],
  };
  const chosen = selected === 'agent-plugin' ? pluginManifest : selected === 'claude-plugin' ? claudeManifest : 'SKILL.md';
  for (const path of paths) {
    if (path !== chosen && (/^(?:\.[^/]+\/)?plugin\.json$|^gemini-extension\.json$|^SKILL\.md$/u.test(path))) {
      model.diagnostics.push({ level: 'info', code: 'manifest_ignored', path });
    }
    reportIgnored(model, path);
  }
  if (selected === 'claude-plugin') {
    if (manifest.dependencies) model.unsupported.push({ kind: 'dependencies', path: claudeManifest, reason: 'dependency_missing' });
    if (object(manifest.network)) model.requested_hosts = strings(manifest.network.hosts);
    for (const field of ['hooks', 'agents', 'mods', 'workflows', 'themes', 'monitors', 'channels']) {
      if (field in manifest) reportIgnored(model, field);
    }
  }
  if (selected === 'agent-plugin') {
    const extension = readExtension(manifest.extensions, 'ferae-domain');
    if (extension) model.domain = inspectDomain(extension.value, files, extension.key);
  }
  inspectSkills(files, paths, manifest, model);
  if (selected === 'agent-skill') {
    const skill = model.skills[0];
    model.name = skill.name;
    model.description = skill.description;
    model.license = skill.license;
  } else inspectServers(files, manifest, model);
  const plan = inspectExecution(files, model);
  if (plan.tools.length || plan.diagnostics.length) model.execution = plan;
  if (plan.tools.length) model.unsupported = model.unsupported.filter(issue => !resolvedByPlan(issue, plan));
  return model;
}
