import { array, bool, choice, list, nullable, obj, str, type ContractMap, type JsonSchema } from '../../api-schema.js';
import { pluginContracts } from '../../plugins/contracts.js';
import { levels } from './compatibility.js';
import { ecosystems } from './sources.js';

const ecosystem = choice(...ecosystems);
const compatibility = obj({
  ecosystem, level: choice(...levels), converted: bool, diagnostics: array(str), permissions: array(str), added: array(str),
}, ['ecosystem', 'level', 'converted', 'diagnostics', 'permissions', 'added']);
const source = obj({ id: str, source: choice('upload', 'github', 'https', 'local'), sha256: str, version: str,
  commit: nullable(str), repo: str, entry: nullable(str), ecosystem, converted: bool, diagnostics: array(str) }, ['id', 'source', 'sha256', 'version']);
const legacy = pluginContracts['POST /plugin-packages'];
const pkg = legacy.response![201];
const result = obj({ ...pkg.properties as Record<string, JsonSchema>, compatibility, source },
  [...pkg.required as string[], 'compatibility', 'source']);
const archive = { consumes: legacy.consumes, body: legacy.body };
const row = { id: str, title: str, description: str, ecosystem, version: str, sha256: str, entry: str };
const required = ['id', 'title', 'description', 'ecosystem', 'version', 'sha256'];
const expected = { ...obj({ source: choice('local', 'github', 'https'), ecosystem, version: str,
  entry: nullable(str), repo: nullable(str), commit: nullable(str) }, ['source', 'ecosystem', 'version', 'entry', 'repo', 'commit']),
  additionalProperties: false };

export const marketplaceContracts: ContractMap = {
  'POST /plugin-packages': {
    ...legacy, summary: 'Check and archive a ZIP, tar.gz, SKILL.md or JSON package with its source lock', response: { 201: result },
  },
  'GET /plugin-catalog': {
    summary: 'Search operator-pinned sources without fetching remote content',
    querystring: obj({ q: str, ecosystem }),
    response: { 200: list(obj({ ...row, source: choice('local','github','https'), commit: str, repo: str }, [...required, 'source'])) },
  },
  'POST /plugin-catalog/:id/preview': {
    summary: 'Verify, normalize and archive the selected source without installation or grants',
    description: 'Repeat the selected version, source and ecosystem. Use explicit nulls for absent entry, repo and commit. Legacy clients may omit expected.',
    body: { ...obj({ sha256: str, expected }, ['sha256']), additionalProperties: false }, response: { 201: result, 503: obj() },
  },
  'POST /plugin-catalog/inspect': {
    ...archive, summary: 'Inspect marketplace members and skills without saving or following external sources',
    response: { 200: list(obj({ ...row, level: choice('unsupported','refused'), reason: str }, [...required, 'entry'])) },
  },
  'POST /plugin-catalog/import': {
    ...archive, summary: 'Import one selected archive member for review',
    querystring: obj({ entry: str, sha256: str }, ['entry']), response: { 201: result },
  },
  'GET /plugin-packages/:id/compatibility': {
    summary: 'Compare required permissions to the currently enabled version and read prior source locks',
    response: { 200: obj({ compatibility, sources: array(source) }, ['compatibility','sources']) },
  },
};
