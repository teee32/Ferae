// Workspace administration over Ferae's own session. No Workbench IDs,
// vault operations, ambient grants or automatic retries.
import { z } from 'zod';
import type { operations } from '../generated-api.js';
import { DomainError } from './client.js';
import { readingTransport } from './reading.js';

type Result<K extends keyof operations, S extends number = 200> =
  operations[K]['responses'] extends Record<S, { content: { 'application/json': infer T } }> ? T : never;
type Input<K extends keyof operations> =
  operations[K] extends { requestBody: { content: { 'application/json': infer T } } } ? T : never;
type Filters = operations['get_plugin_catalog']['parameters']['query'];
export type CatalogItem = Result<'get_plugin_catalog'>['items'][number];
export type ArchiveItem = Result<'post_plugin_catalog_inspect'>['items'][number];
export type PluginInstallation = Result<'get_plugins__id'>;
export type PluginPreview = Result<'post_plugin_catalog__id_preview', 201>;

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.int().positive();
const active = z.strictObject({ id: z.uuid(), version: revision }).nullable();
const names = z.array(z.string().min(1));
const limits = z.strictObject({
  call_timeout_ms: revision.optional(), max_output_bytes: revision.optional(), max_calls_per_task: revision.optional(),
});
// Reject unexpected fields locally, including secret material in a JSON pipe.
// Ferae remains responsible for authorization and capability validation.
const grant = z.strictObject({
  version: revision, skills: names, domain: z.boolean().optional(),
  execution: z.strictObject({ tools: names, environments: z.array(z.enum(['bubblewrap','workspace','container','vm'])) }).optional(),
  frontend: z.strictObject({ sha256: sha, tools: names }).optional(),
  servers: z.record(z.string(), z.strictObject({
    enabled: z.literal(true), tools: names, idempotent_tools: names.optional(), limits: limits.optional(),
    auth: z.strictObject({
      header: z.enum(['Authorization', 'x-api-key']), scheme: z.enum(['Bearer', '']),
    }).optional(),
  })).optional(),
}) satisfies z.ZodType<Input<'put_plugins__id_grant'>>;
export type PluginGrant = z.infer<typeof grant>;

function checked<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new DomainError(400, 'invalid_plugin_input');
  return parsed.data;
}
const installation = (id: string) => '/plugins/' + checked(z.uuid(), id);

export function connectPluginAdmin(options: Parameters<typeof readingTransport>[0] = {}) {
  const { get, post, request } = readingTransport(options);
  async function upload<T>(path: string, file: File): Promise<T> {
    if (!file.size || file.size > 64 * 1024 * 1024) throw new DomainError(400, 'invalid_plugin_size');
    const body = new FormData();
    body.set('file', file);
    return (await request(path, { method: 'POST', body })).json();
  }
  async function change(id: string, method: 'PUT' | 'DELETE', value: object): Promise<PluginInstallation> {
    return (await request(installation(id) + (method === 'PUT' ? '/grant' : ''), {
      method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
    })).json();
  }
  return {
    capabilities: () => get<Result<'get_plugin_capabilities'>>('/plugin-capabilities'),
    catalog({ q, ecosystem }: Filters = {}) {
      const query = new URLSearchParams();
      if (q) query.set('q', q);
      if (ecosystem) query.set('ecosystem', ecosystem);
      return get<Result<'get_plugin_catalog'>>('/plugin-catalog?' + query);
    },
    /** Replay the exact selected row, even when several entries share a ZIP. */
    preview({ id, source, ecosystem, version, entry, repo, commit, sha256 }: CatalogItem) {
      const key = checked(z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/), id);
      const body = {
        sha256: checked(sha, sha256),
        expected: { source, ecosystem, version, entry: entry ?? null, repo: repo ?? null, commit: commit ?? null },
      } satisfies Input<'post_plugin_catalog__id_preview'>;
      return post<PluginPreview>('/plugin-catalog/' + key + '/preview', body);
    },
    inspect: (file: File) => upload<Result<'post_plugin_catalog_inspect'>>('/plugin-catalog/inspect', file),
    upload: (file: File) => upload<Result<'post_plugin_packages', 201>>('/plugin-packages', file),
    importEntry(file: File, row: ArchiveItem) {
      const query = new URLSearchParams({
        entry: checked(z.string().min(1), row.entry), sha256: checked(sha, row.sha256),
      });
      return upload<Result<'post_plugin_catalog_import', 201>>('/plugin-catalog/import?' + query, file);
    },
    packages: () => get<Result<'get_plugin_packages'>>('/plugin-packages'),
    async review(id: string) {
      const path = '/plugin-packages/' + checked(z.uuid(), id);
      const pkg = await get<Result<'get_plugin_packages__id'>>(path);
      const info = await get<Result<'get_plugin_packages__id_compatibility'>>(path + '/compatibility');
      return { pkg, ...info };
    },
    stage: (id: string) => post<Result<'post_plugins', 201>>('/plugins', { package_id: checked(z.uuid(), id) }),
    list: () => get<Result<'get_plugins'>>('/plugins'),
    show: (id: string) => get<PluginInstallation>(installation(id)),
    grant: (id: string, exact: PluginGrant) => change(id, 'PUT', checked(grant, exact)),
    prepare: (id: string, version: number) =>
      post<PluginInstallation>(installation(id) + '/prepare', { version: checked(revision, version) }),
    tools: (id: string) => get<Result<'get_plugins__id_tools'>>(installation(id) + '/tools'),
    /** Optionally require the reviewed active revision, or null if there must be none. */
    enable: (id: string, version: number, catalogDigest: string, expectedActive?: z.infer<typeof active>) =>
      post<PluginInstallation>(installation(id) + '/enable', {
        version: checked(revision, version), catalog_digest: checked(sha, catalogDigest),
        ...(expectedActive !== undefined && { expected_active: checked(active, expectedActive) }),
      } satisfies Input<'post_plugins__id_enable'>),
    disable: (id: string, version: number) =>
      post<PluginInstallation>(installation(id) + '/disable', { version: checked(revision, version) }),
    remove: (id: string, version: number) => change(id, 'DELETE', { version: checked(revision, version) }),
  };
}
