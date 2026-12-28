import { invalid, readText, type Files } from './adapter-input.js';
import { schema, type Domain } from './domain-model.js';

export function inspectDomain(value: unknown, files: Files, key = 'ferae-domain'): Domain {
  const path = 'plugin.json.extensions.' + key;
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    invalid([path, ...issue.path].join('.') + ': ' + issue.message);
  }
  const domain = parsed.data;
  if (!domain.api_versions.includes(1)) invalid(path + '.api_versions: host supports v1');
  for (const key of ['tools', 'capabilities'] as const) {
    const names = domain[key].map(item => item.name);
    if (new Set(names).size !== names.length) invalid(path + '.' + key + ': duplicate dependency');
  }
  if (domain.frontend && (!files.has(domain.frontend) || !readText(files, domain.frontend).trim())) {
    invalid(path + '.frontend: missing or empty ' + domain.frontend);
  }
  return domain;
}
