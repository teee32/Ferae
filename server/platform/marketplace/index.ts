import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../../auth.js';
import { db, transaction, type PoolClient } from '../../db.js';
import { HttpError } from '../../errors.js';
import { invalid, json } from '../../plugins/adapter-input.js';
import { getPackage, requirePlugins, reviewFile, storePackage, type Installation, type Package } from '../../plugins/store.js';
import { digest } from '../../research/text.js';
import type { User } from '../../types.js';
import { uuid } from '../../validation.js';
import { verifyFrontendGrant } from '../plugin-grants.js';
import { compatibility } from './compatibility.js';
import { portableExtensionNote } from './convert.js';
import { listEntries, readImport } from './entries.js';
import { normalizeImport, type ImportInfo } from './normalize.js';
import { bounded, changed, commit, ecosystems, listing, maxArchive, repo, retrieve, selector, sha, sources, tooLarge, version, type Source } from './sources.js';

export { normalizeImport } from './normalize.js';
export { marketplaceContracts } from './contracts.js';

function admin(req: FastifyRequest) {
  const user = requireUser(req);
  requirePlugins(user, true);
  return user;
}

async function compare(user: User, pkg: Package, info: ImportInfo, conn: PoolClient | typeof db = db) {
  const current = (await conn.query<Pick<Installation, 'digest' | 'files' | 'model' | 'permissions'>>(
    `SELECT p.digest,p.files,p.model,i.permissions FROM plugin_installations i
      JOIN plugin_packages p ON p.id=i.package_id AND p.workspace_id=i.workspace_id
      WHERE i.workspace_id=$1 AND i.slug=$2 AND i.state='enabled'`, [user.workspace_id, pkg.name],
  )).rows[0];
  const domain = pkg.model.domain;
  let workerProblem: string | undefined;
  if (domain?.frontend?.endsWith('.js')) {
    // Check the archived bytes with the grant validator, including its size,
    // UTF-8, required capability and digest rules. No worker is run or granted.
    try {
      await verifyFrontendGrant(pkg, {
        sha256: pkg.files.find(f => f.path === domain.frontend)?.sha256 ?? '',
        tools: domain.tools.map(t => t.name),
      });
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      workerProblem = error.message;
    }
  }
  return compatibility(pkg, info, current, workerProblem);
}

async function stage(user: User, data: Buffer, filename: string, entry?: string, format?: string, origin?: Source) {
  const input = await readImport(data, filename);
  const normalized = normalizeImport(input, format, entry);
  if (origin && normalized.ecosystem !== origin.ecosystem) throw changed();
  const { files, model, ecosystem, diagnostics, converted } = normalized;
  const source = {
    id: origin?.id ?? 'upload', source: origin?.source ?? 'upload', sha256: digest(data),
    ...(origin?.source === 'github' && { commit: origin.commit, repo: origin.repo }),
    version: origin?.version ?? model.version ?? digest(data), entry: normalized.entry,
  };
  return transaction(async client => {
    if (origin) {
      // A different archive may normalize to a different package_id, so the
      // package source primary key alone cannot pin an operator's release.
      // Serialize the first preview even across different file tree shapes.
      const key = JSON.stringify([user.workspace_id, source.id, source.entry ?? '']);
      await client.query('SELECT pg_advisory_xact_lock(7631053,hashtext($1))', [key]);
      const conflict = await client.query(`SELECT 1 FROM plugin_package_sources s
        JOIN plugin_packages p ON p.id=s.package_id
        WHERE p.workspace_id=$1 AND s.source_id=$2 AND s.entry=$3
          AND (s.version=$4 OR s.archive_sha256=$5)
          AND (s.version<>$4 OR s.archive_sha256<>$5 OR s.source_kind<>$6
            OR s.git_sha IS DISTINCT FROM $7 OR s.ecosystem<>$8)
        LIMIT 1`, [user.workspace_id, source.id, source.entry ?? '', source.version, source.sha256,
        source.source, source.commit, ecosystem]);
      if (conflict.rowCount) throw changed();
    }
    // Store files only once across simultaneous previews, including separate
    // workspaces sharing the same content-addressed directory. Lock by shape
    // so different encodings of the same tree cannot race an in-progress write.
    const shape = [...files.keys()].sort().map(name => [name, files.get(name)!.length]);
    await client.query('SELECT pg_advisory_xact_lock(7631052,hashtext($1))', [digest(JSON.stringify(shape))]);
    const pkg = await storePackage(user, files, model, client);
    const created = await client.query(`INSERT INTO plugin_package_sources
      (package_id,source_id,source_kind,archive_sha256,git_sha,version,entry,ecosystem,converted,diagnostics)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`, [
      pkg.id, source.id, source.source, source.sha256, source.commit, source.version, source.entry ?? '',
      ecosystem, converted, JSON.stringify(diagnostics),
    ]);
    if (!created.rowCount) {
      const existing = await client.query(`SELECT 1 FROM plugin_package_sources
        WHERE package_id=$1 AND source_id=$2 AND archive_sha256=$3 AND entry=$4
          AND source_kind=$5 AND git_sha IS NOT DISTINCT FROM $6 AND version=$7 AND ecosystem=$8`,
      [pkg.id, source.id, source.sha256, source.entry ?? '', source.source, source.commit, source.version, ecosystem]);
      if (!existing.rowCount) throw changed();
    }
    return { ...pkg, source, compatibility: await compare(user, pkg, normalized, client) };
  });
}

/** The legacy upload path uses this same inert validation and source lock.
 * Creating or enabling an installation remains a separate explicit operation. */
export function importPackage(user: User, data: Buffer, filename: string, format?: string) {
  requirePlugins(user, true);
  return bounded(() => stage(user, data, filename, undefined, format));
}

async function upload(req: FastifyRequest) {
  const file = await req.file({ limits: { files: 1, fileSize: maxArchive } });
  if (!file) invalid('请选择归档、SKILL.md 或 JSON 清单');
  const data = await file.toBuffer().catch(() => { throw tooLarge(); });
  if (file.file.truncated) throw tooLarge();
  return { data, filename: file.filename };
}

const filters = z.strictObject({ q: z.string().trim().max(180).optional(), ecosystem: z.enum(ecosystems).optional() });
const selection = z.strictObject({ entry: selector, sha256: sha.optional() });
// Missing expected means the legacy digest-only request. In a new request
// explicit null pins the absence of an entry, repository or commit.
const expected = z.strictObject({
  source: z.enum(['local', 'github', 'https']), ecosystem: z.enum(ecosystems), version,
  entry: selector.nullable(), repo: repo.nullable(), commit: commit.nullable(),
});
const preview = z.strictObject({ sha256: sha, expected: expected.optional() });
const malformed = () => new HttpError(400, 'invalid_catalog_request', '请检查来源、条目和归档摘要');
type ById = { Params: { id: string } };

export function registerMarketplace(app: FastifyInstance) {
  const path = '/api/v1/plugin-catalog';
  app.get(path, async req => {
    admin(req);
    const filter = filters.safeParse(req.query);
    if (!filter.success) throw malformed();
    const { q, ecosystem } = filter.data;
    const items = (await sources()).map(listing).filter(row =>
      (!ecosystem || row.ecosystem === ecosystem) && (!q ||
        [row.id, row.title, row.description, row.version, row.ecosystem, row.source, row.entry, row.sha256, row.repo, row.commit]
          .some(field => field?.toLowerCase().includes(q.toLowerCase()))));
    return { items };
  });

  app.post<ById>(path + '/:id/preview', async (req, reply) => {
    const user = admin(req);
    const pin = preview.safeParse(req.body);
    if (!pin.success) throw malformed();
    const source = (await sources()).find(item => item.id === req.params.id);
    if (!source) throw new HttpError(404, 'plugin_source_missing', '未配置此插件来源');
    const row = listing(source);
    const seen = pin.data.expected;
    if (seen && (row.source !== seen.source || row.ecosystem !== seen.ecosystem || row.version !== seen.version ||
        (row.entry ?? null) !== seen.entry || (row.repo ?? null) !== seen.repo || (row.commit ?? null) !== seen.commit)) {
      throw changed();
    }
    return bounded(async () => {
      const { data, filename } = await retrieve(source, pin.data.sha256);
      const result = await stage(user, data, filename, source.entry, undefined, source);
      return reply.code(201).send(result);
    });
  });

  app.post(path + '/inspect', async req => {
    admin(req);
    return bounded(async () => {
      const { data, filename } = await upload(req);
      return { items: listEntries(await readImport(data, filename), digest(data)) };
    });
  });

  app.post(path + '/import', async (req, reply) => {
    const user = admin(req);
    const selected = selection.safeParse(req.query);
    if (!selected.success) throw malformed();
    return bounded(async () => {
      const { data, filename } = await upload(req);
      if (selected.data.sha256 && selected.data.sha256 !== digest(data)) throw changed();
      return reply.code(201).send(await stage(user, data, filename, selected.data.entry));
    });
  });

  app.get<ById>('/api/v1/plugin-packages/:id/compatibility', async req => {
    const user = admin(req);
    const pkg = await getPackage(user, uuid(req.params.id));
    const records = (await db.query<ImportInfo & { id: string; source: string; sha256: string; version: string }>(
      `SELECT source_id AS id,source_kind AS source,archive_sha256 AS sha256,git_sha AS commit,
        version,NULLIF(entry,'') AS entry,ecosystem,converted,diagnostics FROM plugin_package_sources
        WHERE package_id=$1 ORDER BY created_at DESC,source_id LIMIT 100`, [pkg.id],
    )).rows;
    let info: ImportInfo = records[0] ?? { ecosystem: pkg.model.format, converted: false, diagnostics: [] };
    // Source records predate namespace diagnostics. Recompute from verified
    // original bytes for the current review only, keeping the history intact.
    if (pkg.model.spec_version === '1.1.0') {
      const text = await reviewFile(pkg, 'plugin.json');
      const note = portableExtensionNote(json(new Map([['plugin.json', Buffer.from(text)]]), 'plugin.json'));
      if (note && !info.diagnostics.includes(note)) info = { ...info, diagnostics: [note, ...info.diagnostics] };
    }
    return { compatibility: await compare(user, pkg, info), sources: records };
  });
}
