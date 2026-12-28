import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { XMLParser } from 'fast-xml-parser';
import { db } from '../db.js';
import { getDocument } from '../access.js';
import { HttpError } from '../errors.js';
import type { User } from '../types.js';
import { getRevision } from './parsers.js';
import { readArchive, safeArchivePath } from './sources.js';
import type { Revision } from './types.js';

const VERSION = 'native-cover-1';
const MAX_BYTES = 64 * 1024 * 1024;
const active = new Set<string>();
export interface CoverStatus { status: 'pending' | 'generating' | 'ready' | 'unavailable' | 'failed'; revision_id: string; rendered_revision_id: string; error: string | null }
interface CoverRow extends CoverStatus { image: Buffer | null }
const items = <T>(value: T | T[] | undefined): T[] => value === undefined ? [] : Array.isArray(value) ? value : [value];

/** Read only local manifest-declared PNG/JPEG covers; never follow EPUB URLs. */
export function epubCover(data: Uint8Array): Uint8Array | null {
  const files = readArchive(data, MAX_BYTES);
  const parser = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, processEntities: false });
  const container = files['META-INF/container.xml'];
  if (!container || container.byteLength > 1024 * 1024) return null;
  const root = items<{ '@_full-path'?: string }>(parser.parse(new TextDecoder().decode(container))?.container?.rootfiles?.rootfile)[0];
  if (!root?.['@_full-path']) return null;
  const packagePath = safeArchivePath(root['@_full-path']);
  const bytes = files[packagePath];
  if (!bytes || bytes.byteLength > 2 * 1024 * 1024) return null;
  const book = parser.parse(new TextDecoder().decode(bytes))?.package;
  const meta = items<{ '@_name'?: string; '@_content'?: string }>(book?.metadata?.meta).find(value => value['@_name'] === 'cover');
  const cover = items<{ '@_id'?: string; '@_properties'?: string; '@_href'?: string; '@_media-type'?: string }>(book?.manifest?.item)
    .find(item => item['@_properties']?.split(/\s/u).includes('cover-image') || (meta?.['@_content'] && item['@_id'] === meta['@_content']));
  if (!cover?.['@_href'] || !['image/png','image/jpeg'].includes(cover['@_media-type'] ?? '')) return null;
  const href = decodeURIComponent(cover['@_href'].split('#')[0]!);
  if (/^[a-z][\w+.-]*:/iu.test(href) || href.startsWith('/')) throw new HttpError(422, 'cover_path', '封面必须是 EPUB 内的图片');
  const clean = safeArchivePath(path.posix.join(path.posix.dirname(packagePath), href));
  const image = files[clean];
  if (!image || image.byteLength > 8 * 1024 * 1024) return null;
  return image;
}

/** Native rendering is bounded and terminable independently of the API process. */
export async function renderCover(data: Uint8Array, format: 'pdf' | 'image'): Promise<Buffer> {
  if (data.byteLength > MAX_BYTES) throw new HttpError(413, 'cover_too_large', '资料过大，使用标题封面');
  const worker = new Worker(new URL('./cover-render-worker.mjs', import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: 192, stackSizeMb: 4 }, execArgv: [] });
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('cover_timeout')), 15_000);
      worker.once('error', error => { clearTimeout(timer); reject(error); });
      worker.once('exit', () => { clearTimeout(timer); reject(new Error('cover_worker_stopped')); });
      worker.once('message', (result: { image?: Uint8Array; error?: string }) => {
        clearTimeout(timer);
        if (!result.image || result.image.byteLength > 2 * 1024 * 1024) reject(new Error('cover_render_failed'));
        else resolve(Buffer.from(result.image));
      });
      const copy = Uint8Array.from(data);
      worker.postMessage({ data: copy, format }, [copy.buffer]);
    });
  } finally { await worker.terminate(); }
}

async function renderRevision(documentId: string, revision: Revision): Promise<Revision> {
  if (revision.mime === 'application/pdf') return revision;
  let id: string | undefined;
  if (revision.format === 'latex') id = (await db.query<{ pdf_revision_id: string }>('SELECT pdf_revision_id FROM latex_compilations WHERE revision_id=$1', [revision.id])).rows[0]?.pdf_revision_id;
  if (revision.format === 'office') id = (await db.query<{ revision_id: string }>("SELECT revision_id FROM document_derivatives WHERE source_revision_id=$1 AND kind='office_pdf'", [revision.id])).rows[0]?.revision_id;
  return id ? getRevision(documentId, id) : revision;
}

async function generate(source: Revision, rendered: Revision, attempt: string): Promise<void> {
  const key = `${source.id}:${rendered.id}`;
  active.add(key);
  try {
    if (Number(rendered.byte_size) > MAX_BYTES) throw new Error('cover_too_large');
    const data = await readFile(rendered.storage_path);
    const format = rendered.mime === 'application/pdf' || rendered.format === 'pdf' ? 'pdf' : 'image';
    const input = format === 'pdf' ? data : epubCover(data);
    const image = input ? await renderCover(input, format) : null;
    await db.query(`UPDATE document_covers SET status=$4,image=$5,error=NULL,updated_at=now()
      WHERE revision_id=$1 AND rendered_revision_id=$2 AND generator_version=$3 AND attempt=$6`, [source.id, rendered.id, VERSION, image ? 'ready' : 'unavailable', image, attempt]);
  } catch {
    await db.query(`UPDATE document_covers SET status='failed',error='封面生成失败，可重试或继续使用标题封面',updated_at=now()
      WHERE revision_id=$1 AND rendered_revision_id=$2 AND generator_version=$3 AND attempt=$4`, [source.id, rendered.id, VERSION, attempt]).catch(() => undefined);
  } finally { active.delete(key); }
}

export async function getCover(user: User, documentId: string, revisionId?: string, retry = false): Promise<CoverRow> {
  await getDocument(user, documentId);
  const source = await getRevision(documentId, revisionId);
  const rendered = await renderRevision(documentId, source);
  if (rendered.mime !== 'application/pdf' && !['pdf','epub'].includes(rendered.format)) return { status: 'unavailable', revision_id: source.id, rendered_revision_id: rendered.id, image: null, error: null };
  await db.query(`INSERT INTO document_covers(revision_id,rendered_revision_id,generator_version,status)
    VALUES($1,$2,$3,'pending') ON CONFLICT DO NOTHING`, [source.id, rendered.id, VERSION]);
  if (retry) await db.query(`UPDATE document_covers SET status='pending',error=NULL WHERE revision_id=$1 AND rendered_revision_id=$2 AND generator_version=$3 AND status IN('failed','unavailable')`, [source.id, rendered.id, VERSION]);
  if (active.size < 2 && !active.has(`${source.id}:${rendered.id}`)) {
    const key = `${source.id}:${rendered.id}`;
    active.add(key);
    const attempt = randomUUID();
    try {
      const claimed = await db.query(`UPDATE document_covers SET status='generating',attempt=$4,updated_at=now()
        WHERE revision_id=$1 AND rendered_revision_id=$2 AND generator_version=$3
        AND (status='pending' OR (status='generating' AND updated_at<now()-interval '1 minute')) RETURNING revision_id`, [source.id, rendered.id, VERSION, attempt]);
      if (claimed.rowCount) void generate(source, rendered, attempt);
      else active.delete(key);
    } catch (error) { active.delete(key); throw error; }
  }
  const row = (await db.query<CoverRow>('SELECT revision_id,rendered_revision_id,status,image,error FROM document_covers WHERE revision_id=$1 AND rendered_revision_id=$2 AND generator_version=$3', [source.id, rendered.id, VERSION])).rows[0];
  if (!row) throw new HttpError(404, 'cover_unavailable', '封面暂不可用');
  await getDocument(user, documentId);
  return row;
}
