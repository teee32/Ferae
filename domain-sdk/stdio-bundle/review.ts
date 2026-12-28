// Node-only static checks. Do not import, resolve, compile or run package code.
import ts from 'typescript';
import { z } from 'zod';
import { hasLiteralCredential } from '../../server/platform/execution/credentials.js';
import { json, readText, type Files } from '../../server/plugins/adapter-input.js';

export class BundleError extends Error {}
export function requireCheck(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new BundleError(reason);
}

const npmName = z.string().max(128).regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/);
const stable = /^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/;
export const release = z.strictObject({
  name: npmName, version: z.string().regex(stable), integrity: z.string().regex(/^sha512-[a-zA-Z0-9+/]{86}==$/),
});
const requirements = z.record(npmName, z.string().max(256));
const metadata = z.object({
  name: npmName, version: z.string().regex(stable), license: z.string().max(160).optional(),
  bin: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
  dependencies: requirements.optional(), peerDependencies: requirements.optional(),
  scripts: z.record(z.string(), z.string()).optional(),
});
export type PackageInfo = z.infer<typeof metadata>;

// A conservative, flat subset, not dependency resolution. A matching stable
// alternative must be an exact release, ^major, ^x.y.z or ~x.y.z.
function accepts(range: string, version: string) {
  return range.split('||').some(part => {
    const rule = part.trim();
    if (rule === version) return true;
    if (/^\^(?:0|[1-9]\d{0,7})$/.test(rule)) return rule.slice(1) === version.split('.')[0];
    if (!/^[~^]/.test(rule) || !stable.test(rule.slice(1))) return false;
    const [major, minor, patch] = version.split('.').map(Number);
    const [a, b, c] = rule.slice(1).split('.').map(Number);
    if (major !== a) return false;
    if (rule[0] === '^' && a > 0) return minor > b || minor === b && patch >= c;
    return minor === b && (rule[0] === '~' || b > 0 ? patch >= c : patch === c);
  });
}

export function checkClosure(root: string, packages: Map<string, PackageInfo>) {
  const reachable = new Set([root]);
  for (const name of reachable) {
    const pkg = packages.get(name)!;
    for (const group of [pkg.dependencies, pkg.peerDependencies]) {
      for (const [key, range] of Object.entries(group ?? {})) {
        const dep = packages.get(key);
        requireCheck(dep && key !== root && accepts(range, dep.version), 'Missing or incompatible flat dependency');
        reachable.add(key);
      }
    }
  }
  requireCheck(reachable.size === packages.size, 'Unexpected package outside the dependency closure');
}

// Comments and TypeScript declarations in upstream libraries often describe
// credentials. Check executable string literals, including escaped values.
function inspectLiterals(text: string, isJSON: boolean) {
  const source = isJSON ? ts.parseJsonText('data.json', text)
    : ts.createSourceFile('program.js', text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  function visit(node: ts.Node, key = '') {
    if (isJSON && ts.isObjectLiteralExpression(node)) {
      const keys = node.properties.map(p => p.name && ts.isStringLiteral(p.name) ? p.name.text : '');
      requireCheck(new Set(keys).size === keys.length, 'Repeated JSON key');
    }
    if (ts.isStringLiteralLike(node) && node.text) {
      requireCheck(!hasLiteralCredential(node.text) && (!key || !hasLiteralCredential(key + '=' + node.text)),
        'Remove literal credentials from the release');
    } else if (ts.isPropertyAssignment(node) || ts.isVariableDeclaration(node)) {
      if (node.initializer) visit(node.initializer, ts.isStringLiteralLike(node.name) ? node.name.text : node.name.getText(source));
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      visit(node.right, node.left.getText(source));
    } else ts.forEachChild(node, child => visit(child));
  }
  visit(source);
}

export function manifest(files: Files, path: string) {
  const parsed = json(files, path);
  inspectLiterals(readText(files, path), true);
  return parsed;
}

export function reviewRelease(files: Files, pin: z.infer<typeof release>, root: boolean) {
  const raw = manifest(files, 'package/package.json');
  const parsed = metadata.safeParse(raw);
  requireCheck(parsed.success && parsed.data.name === pin.name && parsed.data.version === pin.version,
    'npm package identity mismatch');
  const pkg = parsed.data;
  for (const key of ['optionalDependencies', 'bundleDependencies', 'bundledDependencies', 'os', 'cpu', 'libc', 'gypfile', 'binary']) {
    requireCheck(!Object.hasOwn(raw, key), 'Unsupported optional, bundled or platform-specific package');
  }
  const scripts = Object.keys(pkg.scripts ?? {});
  requireCheck(!scripts.some(k => /^(?:pre|post)?install$/i.test(k)), 'Install hooks are not supported');
  const licenses: string[] = [];
  for (const [path, data] of files) {
    const name = path.slice('package/'.length);
    const license = /^(?:licen[cs]e|notice|copying)(?:[.-][\w.-]+)?$/i.test(name);
    requireCheck(path.startsWith('package/') && !/(?:^|\/)(?:node_modules(?:\/|$)|\.)/i.test(name) &&
      (license || /\.(?:[cm]?js|json|md|txt|map)$/i.test(name) || (!root && /\.[cm]?ts$/i.test(name))) &&
      (!root || !/^(?:deps\/|skills\/|commands\/|(?:plugin|mcp|opencode|server|marketplace|hooks)\.json$|SKILL\.md$)/i.test(name)),
    'Expected a standalone JavaScript package without private or plugin files');
    if (license && data.length) licenses.push(name);
    if (path === 'package/package.json') continue;
    const text = readText(files, path);
    requireCheck(!/-----BEGIN [\w ]{0,64}PRIVATE KEY-----|\b(?:sk-[a-z0-9_-]{16,}|gh[opusr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,})/i.test(text),
      'Remove literal credentials from the release');
    if (/\.(?:md|txt)$/i.test(path)) requireCheck(!hasLiteralCredential(text), 'Remove literal credentials from the release');
    if (/\.json$/i.test(path)) inspectLiterals(text, true);
    else if (/\.[cm]?js$/i.test(path) && (hasLiteralCredential(text) || /\\[ux]/.test(text))) inspectLiterals(text, false);
  }
  requireCheck(pkg.license || licenses.length, 'Missing upstream license information');
  return { pkg, licenses, scripts };
}
