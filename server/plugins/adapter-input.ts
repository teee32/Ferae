import { parseDocument, visit } from 'yaml';
import { HttpError } from '../errors.js';

export type Files = ReadonlyMap<string, Buffer>;
export type Fields = Record<string, unknown>;
export function invalid(message: string): never {
  throw new HttpError(422, 'plugin_package_invalid', message);
}
export function object(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
export function string(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}
export function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

export function readText(files: Files, path: string): string {
  const bytes = files.get(path);
  if (!bytes || bytes.length > 1024 * 1024) invalid('清单或技能文件缺失或超过 1 MiB');
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (text.includes('\0')) invalid('不支持 NUL 字符');
    return text.replace(/\r\n?/gu, '\n');
  } catch { invalid('文本必须是有效的 UTF-8，且不能包含 NUL'); }
}

function check(value: unknown, depth = 0): void {
  if (depth > 32) invalid('清单嵌套过深');
  if (typeof value === 'string' && (value.includes('\0') || /[\uD800-\uDFFF]/u.test(value))) invalid('清单包含无效字符');
  if (typeof value === 'number' && !Number.isFinite(value)) invalid('不支持非有限数字');
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    if (['__proto__', 'prototype', 'constructor', '<<'].includes(key)) invalid('不允许特殊映射键');
    check(key, depth + 1);
    check(item, depth + 1);
  }
}

export function json(files: Files, path: string): Fields {
  const text = readText(files, path);
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { invalid('无效的 JSON 清单'); }
  if (!object(parsed)) invalid('JSON 清单必须是对象');
  check(parsed);
  return parsed;
}

export function frontmatter(text: string): { fields: Fields; body: string } {
  if (!/^---[ \t]*\n/u.test(text)) return { fields: {}, body: text };
  const end = /^---[ \t]*$/gmu;
  end.lastIndex = text.indexOf('\n') + 1;
  const delimiter = end.exec(text);
  if (!delimiter || delimiter.index > 32768) invalid('技能 frontmatter 未闭合或过长');
  const source = text.slice(text.indexOf('\n') + 1, delimiter.index);
  if (/^%/mu.test(source)) invalid('不支持 YAML 指令');
  try {
    const doc = parseDocument(source, {
      schema: 'core', stringKeys: true, resolveKnownTags: false, merge: false,
      logLevel: 'silent', prettyErrors: false,
    });
    if (doc.errors.length || doc.warnings.length) invalid('无效的 YAML');
    visit(doc, {
      Alias: () => invalid('不支持 YAML 别名'),
      Node(_, node, parents) {
        if (node.tag || node.anchor || parents.length > 32) invalid('不支持 YAML 标签、锚点或深层嵌套');
      },
    });
    const fields = doc.toJS({ maxAliasCount: 0 }) ?? {};
    if (!object(fields)) invalid('技能 frontmatter 必须是对象');
    check(fields);
    return { fields, body: text.slice(end.lastIndex).replace(/^\n/u, '') };
  } catch { invalid('技能 frontmatter 无效，禁止锚点、别名、自定义标签及深层嵌套'); }
}

// Resolve paths against the uploaded inventory, never the process working directory.
export function component(value: string): string {
  if (!value.startsWith('./') || /[\\\0]/u.test(value)) invalid('组件路径必须相对于包根目录');
  const path = value.slice(2).replace(/\/$/u, '');
  if (path.split('/').some(part => !part || part === '.' || part === '..')) invalid('不安全的组件路径');
  return path;
}
