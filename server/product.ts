import { readFile } from 'node:fs/promises';

export const product = 'Ferae';
export const apiVersions = ['v1'] as const;
// This is the version of the API description, independent of service SemVer.
export const contractVersion = '2.1.0';
export const appVersion = readFile(new URL('../package.json', import.meta.url), 'utf8')
  .then(text => (JSON.parse(text) as { version: string }).version);
