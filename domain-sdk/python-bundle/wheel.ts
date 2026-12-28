import { createHash } from 'node:crypto';
import { hasLiteralCredential } from '../../server/platform/execution/credentials.js';
import { readText, type Files } from '../../server/plugins/adapter-input.js';
import { requireCheck } from '../stdio-bundle/offline.js';
import { canonical } from './requirements.js';

// Metadata is RFC-style. This adapter intentionally refuses folded fields
// and requires a single, unambiguous value for identity and platform fields.
function headers(text: string) {
  const values = new Map<string, string[]>();
  for (const line of text.split('\n\n', 1)[0].trimEnd().split('\n')) {
    const field = /^([a-z0-9-]+):[ \t]*(.*)$/i.exec(line);
    requireCheck(field, 'Unsupported or ambiguous wheel headers');
    const key = field[1].toLowerCase();
    if (!values.has(key)) values.set(key, []);
    values.get(key)!.push(field[2].trim());
  }
  const all = (key: string) => values.get(key) ?? [];
  const one = (key: string) => {
    const found = all(key);
    requireCheck(found.length <= 1 && (!found.length || found[0]), 'Duplicate or empty wheel header');
    return found[0];
  };
  return { one, all };
}

// Simple unquoted paths only. RECORD itself must be the only unhashed file.
function verifyRecord(files: Files, path: string) {
  const remaining = new Set(files.keys());
  for (const line of readText(files, path).replace(/\n$/, '').split('\n')) {
    const [name, hash, size, ...rest] = line.split(',');
    requireCheck(!rest.length && remaining.delete(name), 'Unexpected or duplicate RECORD entry');
    const bytes = files.get(name)!;
    const valid = name === path ? hash === '' && size === '' :
      size === String(bytes.length) && hash === 'sha256=' + createHash('sha256').update(bytes).digest('base64url');
    requireCheck(valid, 'Invalid RECORD digest or length');
  }
  requireCheck(!remaining.size, 'Incomplete wheel RECORD');
}

// Token is also a common class in syntax highlighters. For Python code, check
// explicit string assignments rather than treating every Token reference as a key.
function sensitive(text: string, program: boolean) {
  if (!program) return hasLiteralCredential(text);
  const assignments = /\b([a-z_][\w-]{0,127})(?:["']\s*:|(?:\s*:\s*(?:str|bytes))?\s*=)\s*[rubf]{0,2}["']{1,3}[^"'\r\n]+/giu;
  for (const [, key] of text.matchAll(assignments)) {
    if (/^(?:token|auth)$/i.test(key) || key.endsWith('_TOKEN') ||
      /(?:^|[-_])(?:authorization|api[-_]?key|(?:access|refresh|auth|github|service|api|client|session)[-_]?token|cookie|password|passwd|(?:client[-_]?)?secret|private[-_]?key)$/i.test(key)) return true;
  }
  if (/\b(?:Bearer[ \t]+[\w.~+/-]{8,}|sk-[a-z0-9_-]{16,}|gh[opusr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,})|-----BEGIN [\w ]{0,64}PRIVATE KEY-----/iu.test(text)) return true;
  for (const [url] of text.matchAll(/[a-z][a-z+.-]{1,24}:\/\/[^\s<>"']+/giu)) {
    if (hasLiteralCredential(url)) return true;
  }
  return false;
}

export function reviewWheel(files: Files, pin: { name: string; version: string; file: string }) {
  const base = canonical(pin.name).replaceAll('-', '_') + '-' + pin.version;
  const dir = base + '.dist-info/';
  const wheel = headers(readText(files, dir + 'WHEEL'));
  requireCheck(wheel.one('wheel-version') === '1.0' && wheel.one('root-is-purelib') === 'true' &&
    wheel.one('tag') === 'py3-none-any' && pin.file === base + '-py3-none-any.whl', 'Expected a py3-none-any pure wheel');
  const meta = headers(readText(files, dir + 'METADATA'));
  requireCheck(canonical(meta.one('name') ?? '') === canonical(pin.name) && meta.one('version') === pin.version,
    'Wheel metadata identity mismatch');
  verifyRecord(files, dir + 'RECORD');
  const roots = new Set<string>();
  const licenses: string[] = [];
  let hasLicense = false;
  for (const path of files.keys()) {
    const info = path.startsWith(dir);
    const code = !info && /\.pyi?$/.test(path);
    requireCheck(/^[\w.-]+(?:\/[\w.-]+)*$/.test(path) && !/(?:^|\/)(?:\.|__pycache__\/|[^/]+\.data\/|(?:sitecustomize|usercustomize|setup)\.py$)/i.test(path)
      && !/\.(?:pth|pyd|pyc|pyo|dll|so|dylib|exe|key|pem)$/i.test(path), 'Unsupported native, private or install-time file');
    const text = readText(files, path);
    if (info) {
      const relative = path.slice(dir.length);
      requireCheck(/^(?:METADATA|WHEEL|RECORD|entry_points\.txt|top_level\.txt|(?:licenses\/)?(?:LICEN[CS]E|NOTICE|COPYING|AUTHORS)[\w.-]*)$/i.test(relative),
        'Unsupported wheel metadata file');
      if (/^(?:licenses\/|LICEN[CS]E|NOTICE|COPYING|AUTHORS)/i.test(relative)) {
        requireCheck(text.trim(), 'Empty license or attribution file');
        if (/^(?:licenses\/)?(?:LICEN[CS]E|COPYING)/i.test(relative)) hasLicense = true;
        licenses.push(path);
      }
    } else {
      requireCheck(!/\.dist-info\//i.test(path) && (code || /\.(?:json|txt|typed)$/.test(path)), 'Unsupported wheel file');
      roots.add(path.split('/')[0].replace(/\.pyi?$/, '').toLowerCase());
    }
    requireCheck(!sensitive(text, code), 'Remove literal credentials from the wheel');
  }
  for (const license of meta.all('license-file')) {
    requireCheck(licenses.includes(dir + 'licenses/' + license) || licenses.includes(dir + license), 'Missing declared license');
  }
  requireCheck(hasLicense || meta.one('license-expression') || meta.one('license'), 'Missing upstream license information');
  return {
    dir, roots, licenses,
    distribution: { version: pin.version, requiresPython: meta.one('requires-python'), requires: meta.all('requires-dist') },
  };
}

export function verifyCommand(files: Files, dir: string, command: string, target: string) {
  const sections = new Set<string>();
  const entries = new Map<string, string>();
  let section = '';
  for (const line of readText(files, dir + 'entry_points.txt').split('\n')) {
    if (!line.trim() || /^[;#]/.test(line)) continue;
    const header = /^\[([\w.-]+)\]$/.exec(line);
    if (header) {
      section = header[1];
      requireCheck(!sections.has(section), 'Duplicate entry point group');
      sections.add(section);
    } else {
      const item = /^([\w.-]+)\s*=\s*(\S.*)$/.exec(line);
      requireCheck(section && item, 'Unsupported entry point declaration');
      if (section === 'console_scripts') {
        requireCheck(!entries.has(item[1]), 'Duplicate console script');
        entries.set(item[1], item[2].trim());
      }
    }
  }
  requireCheck(entries.get(command) === target, 'Pinned console entry does not match this wheel');
  const parts = target.split(':')[0].split('.');
  for (let n = 1; n < parts.length; n++) {
    const parent = parts.slice(0, n).join('/');
    requireCheck(files.has(parent + '/__init__.py') && !files.has(parent + '.py'), 'Missing or ambiguous package');
  }
  const module = parts.join('/');
  requireCheck(files.has(module + '.py') !== files.has(module + '/__init__.py'), 'Missing or ambiguous console module');
}
