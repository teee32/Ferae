import { rm } from 'node:fs/promises';
import { db, transaction, type PoolClient } from '../db.js';

/** Only for files created exclusively by this transaction. */
export interface RevisionFile {
  id: string;
  document_id: string;
  hash: string;
  storage_path: string;
}

/**
 * File-backed revisions outlive their request. Track ownership before writing
 * any bytes. A failed callback cannot commit, but a missing COMMIT response
 * must never cause deletion of a published original.
 */
export async function revisionTransaction<T>(
  files: readonly RevisionFile[],
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
  let completed: { value: T } | undefined;
  try {
    return await transaction(async client => {
      const value = await run(client);
      completed = { value };
      return value;
    });
  } catch (error) {
    if (!completed) {
      await Promise.allSettled(files.map(file => rm(file.storage_path, { force: true })));
      throw error;
    }
    // The original transaction can still be committing. An empty read or an
    // unavailable primary is inconclusive. Keep the bytes and signal failure.
    if (!files.length) throw error;
    for (const file of files) {
      const confirmed = await db.query(`SELECT 1 FROM document_revisions
        WHERE id=$1 AND document_id=$2 AND storage_path=$3 AND hash=$4`,
      [file.id, file.document_id, file.storage_path, file.hash]).catch(() => null);
      if (!confirmed?.rowCount) throw error;
    }
    return completed.value;
  }
}
