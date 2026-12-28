import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { zipSync } from 'fflate';
import { unpackPlugin } from '../../server/plugins/archive.js';
import { inspectPackage } from '../../server/plugins/adapters.js';
import { json, readText } from '../../server/plugins/adapter-input.js';
import { readExtension } from '../../server/plugins/extensions.js';
import type { ToolRegistry } from '../tools.js';

export type Environment = { registry: ToolRegistry; capabilities: Set<string>; programs?: Set<string>; reasons?: Map<string, string> };

// Only public package assets. No working tree, dotfiles, credentials or host modules.
export async function archivePlugin(dir: string, programs = false) {
  const include = new Set(['plugin.json', 'ui', 'sample', 'mcp.json', 'skills', 'LICENSE', 'LICENSE.txt', 'NOTICE', 'NOTICE.txt', 'UPSTREAM-LICENSE.txt']);
  // Script directories require explicit opt-in. Never package a developer's
  // virtual environment or a locally installed dependency tree.
  if (programs) for (const path of ['scripts', 'vendor']) include.add(path);
  const entries: Record<string, Buffer> = Object.create(null);
  let bytes = 0, count = 0;
  async function visit(prefix: string) {
    if (prefix.split('/').length > 12) throw new Error('Package too deep: ' + prefix);
    for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
      if (entry.name.startsWith('.') || ['node_modules', '__pycache__', 'venv'].includes(entry.name)) continue;
      const path = prefix + entry.name;
      if (!prefix && !include.has(path)) continue;
      if (/\.(?:pem|pfx|p12|key|env|sqlite3?|db)$/iu.test(path)) throw new Error('Excluded private file: ' + path);
      if (entry.isDirectory()) { await visit(path + '/'); continue; }
      if (!entry.isFile()) throw new Error('Expected regular file: ' + path);
      const file = await open(join(dir, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const meta = await file.stat();
        if (!meta.isFile() || meta.nlink !== 1) throw new Error('Expected single regular file: ' + path);
        if (++count > 2000 || meta.size > 16 * 1024 ** 2 || (bytes += meta.size) > 64 * 1024 ** 2)
          throw new Error('Package too large: ' + path);
        entries[path] = await file.readFile();
        if (entries[path].length !== meta.size) throw new Error('Package changed during read: ' + path);
      } finally { await file.close(); }
    }
  }
  await visit('');
  const zip = zipSync(Object.fromEntries(Object.keys(entries).sort().map(path => [path, entries[path]])),
    { mtime: new Date(2020, 0, 1) });
  const files = await unpackPlugin(Buffer.from(zip), 'package.zip');
  const model = inspectPackage(files, 'agent-plugin');
  return { zip, files, model };
}

export async function archive(dir: string) {
  const { zip, files, model } = await archivePlugin(dir);
  if (!model.domain) throw new Error('plugin.json.extensions.ferae-domain missing');
  return { zip, files, name: model.name, version: model.version ?? '1', domain: model.domain };
}

export async function loadPackage(dir: string, env: Environment) {
  const pkg = await archive(dir);
  const { domain, files } = pkg;
  const path = 'plugin.json.extensions.' + readExtension(json(files, 'plugin.json').extensions, 'ferae-domain')!.key;
  const warnings: string[] = [];
  // The Workbench v1 file contract caps the full type, including the slash.
  for (const key of ['inputs', 'outputs'] as const) {
    const index = domain[key].findIndex(media => media.length > 100);
    if (index >= 0) throw new Error(`${path}.${key}[${index}]: Workbench media types are limited to 100 characters`);
  }
  function available(key: 'tools' | 'capabilities') {
    return domain[key].flatMap(({ name, required }, index) => {
      const reserved = key === 'tools' && name === 'agent';
      if (!reserved && (key === 'tools' ? env.registry.get(name) : env.capabilities.has(name))) return [name];
      const reason = reserved ? 'reserved Workbench template' : env.reasons?.get(name);
      const issue = `${path}.${key}[${index}]: ${name}` + (reason ? ' · ' + reason : '');
      if (required) throw new Error('Missing required dependency ' + issue);
      warnings.push('Missing optional dependency ' + issue);
      return [];
    });
  }
  const samples = [...files.keys()].filter(path => path.startsWith('sample/'));
  if (samples.length > 1) throw new Error('sample/: provide at most one UTF-8 input');
  const sample = samples[0];
  if (sample && (Object.hasOwn(Object.prototype, sample.slice(7)) || !/^sample\/[\p{L}\p{N}][\p{L}\p{N}\p{M} _.-]{0,120}$/u.test(sample))) {
    throw new Error('Expected a single Workbench filename under sample/: ' + sample);
  }
  return {
    ...pkg, warnings, tools: available('tools'), capabilities: available('capabilities'),
    // Format bindings are keyed by filename across extensions in the same host.
    title: sample?.slice(7) ?? pkg.name + '.input', text: sample ? readText(files, sample) : '',
  };
}
export type Package = Awaited<ReturnType<typeof loadPackage>>;
