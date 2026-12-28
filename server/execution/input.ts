import { HttpError } from '../errors.js';
import { object, oneOf, text } from '../validation.js';

export const invalid = () => new HttpError(400, 'INVALID_EXECUTION_INPUT', '请检查清单、任务参数和文件名，禁止传入私钥');
export function fileName(value: unknown) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value)) throw invalid();
  return value;
}

export function taskSpec(value: unknown, mode: string) {
  const body = object(value);
  if (/PRIVATE KEY/i.test(JSON.stringify(body))) throw invalid();
  const kind = oneOf(body.kind, ['apply', 'submit'] as const, 'kind');
  if (body.requireMode !== undefined && body.requireMode !== mode) throw invalid();
  const input = object(body.manifest);
  if (Object.keys(input).some(key => !['mode','schema','modules'].includes(key))) throw invalid();
  if (input.schema !== 1 || input.mode !== mode || !Array.isArray(input.modules) || input.modules.length > 64) throw invalid();
  const modules = input.modules.map(item => {
    const m = object(item);
    if (Object.keys(m).some(key => !['name','version','install','verify'].includes(key))) throw invalid();
    return { name: text(m.name, 'name'), version: text(m.version, 'version'),
      install: text(m.install, 'install', 16000), verify: text(m.verify, 'verify', 16000) };
  });
  if (new Set(modules.map(m => m.name)).size !== modules.length) throw invalid();
  const manifest = { schema: 1, mode, modules };
  if (kind === 'apply') return { kind, manifest };
  const files = Object.fromEntries(Object.entries(object(body.files ?? {})).map(([name, data]) => {
    if (typeof data !== 'string') throw invalid();
    return [fileName(name), data];
  }));
  return { kind, manifest, command: text(body.command, 'command', 64000), files };
}
