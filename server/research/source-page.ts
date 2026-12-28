import { documentReadSql } from '../access.js';
import { db } from '../db.js';
import { HttpError } from '../errors.js';
import type { User } from '../types.js';

interface Page {
  revision_id?: string;
  block_id?: string;
  offset: number;
  limit: number;
}

/**
 * Permissions, the pinned revision, its fingerprint and the page must come
 * from one snapshot. Preserve empty pages (and revisions without an index).
 * Do not aggregate all block text in PostgreSQL or repeat large warning arrays.
 */
export async function sourcePage(user: User, id: string, page: Page) {
  const { rows } = await db.query(
    `SELECT b.id,b.document_id,r.id AS revision_id,b.ordinal,b.text,b.heading,b.locator,b.content_hash,
      CASE WHEN row_number() OVER (ORDER BY b.ordinal)=1 THEN (
        SELECT row_to_json(meta) FROM (
          SELECT block_count,warnings,parser_version,fingerprint FROM document_indexes WHERE revision_id=r.id
        ) meta
      ) END AS source_index
    FROM documents d
    LEFT JOIN document_revisions r ON r.document_id=d.id AND r.id=coalesce($4::uuid,d.current_revision_id)
    LEFT JOIN LATERAL (
      SELECT id,document_id,ordinal,text,heading,locator,content_hash FROM source_blocks
      WHERE revision_id=r.id AND document_id=d.id AND ($5::uuid IS NULL OR id=$5)
      ORDER BY ordinal OFFSET $6 LIMIT $7
    ) b ON true
    WHERE d.id=$2 AND d.workspace_id=$3 AND ${documentReadSql('$1')}
    ORDER BY b.ordinal`,
    [user.id, id, user.workspace_id, page.revision_id ?? null, page.block_id ?? null, page.offset, page.limit],
  );
  const first = rows[0];
  if (!first) throw new HttpError(404, 'DOCUMENT_NOT_FOUND', 'Document not found');
  if (!first.revision_id) throw new HttpError(404, 'revision_not_found', '找不到文件版本');
  const items = first.id
    ? rows.map(({ source_index, ...block }) => {
        void source_index;
        return block;
      })
    : [];
  return {
    items,
    revision_id: first.revision_id,
    index: first.source_index ?? undefined,
    offset: page.offset,
    has_more: items.length === page.limit,
  };
}
