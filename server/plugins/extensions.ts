import { invalid, object } from './adapter-input.js';

// Resolve names only at inspection. Never rewrite archived files, package
// digests, reviewed plans or the grants attached to earlier installations.
const previousNames = {
  'ferae-domain': 'vibe-domain',
  'ferae-execution': 'vibe-execution',
} as const;
type ExtensionName = keyof typeof previousNames;

const supported = new Set([...Object.keys(previousNames), ...Object.values(previousNames)]);
export const supportedExtension = (name: string) => supported.has(name);

export function readExtension(extensions: unknown, name: ExtensionName) {
  if (!object(extensions)) return;
  const previous = previousNames[name];
  const current = Object.hasOwn(extensions, name);
  // Different host versions must not grant different capabilities from
  // a single package. A manifest can use exactly one key per extension.
  if (current && Object.hasOwn(extensions, previous)) {
    invalid(`plugin.json.extensions: ${name} 和 ${previous} 不能同时声明`);
  }
  const key = current ? name : previous;
  if (Object.hasOwn(extensions, key)) return { key, value: extensions[key] };
}
