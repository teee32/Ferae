import { config } from '../config.js';
import { uploadChunkBytes } from './limits.js';
import { readFileSync } from 'node:fs';

function positive(name: string, fallback: number, maximum = Number.MAX_SAFE_INTEGER): number {
  const file = process.env[`${name}_FILE`];
  const value = Number(file ? readFileSync(file, 'utf8').trim() : process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) throw new Error(`${name} must be a positive integer no greater than ${maximum}`);
  return value;
}

/** Request size and document size are deliberately separate limits. */
export const uploadConfig = {
  maxFileBytes: positive('MAX_UPLOAD_BYTES', 2 * 1024 ** 3, 2 * 1024 ** 3),
  chunkBytes: uploadChunkBytes,
  legacyMaxBytes: Math.min(positive('MAX_MULTIPART_UPLOAD_BYTES', 256 * 1024 ** 2), positive('MAX_UPLOAD_BYTES', 2 * 1024 ** 3, 2 * 1024 ** 3)),
  maxActivePerUser: positive('UPLOAD_MAX_ACTIVE_PER_USER', 2, 20),
  temporaryBudget: positive('UPLOAD_TEMP_BUDGET_BYTES', 8 * 1024 ** 3),
  reserveFreeBytes: positive('UPLOAD_MIN_FREE_BYTES', 1024 ** 3),
  maxWriters: 4,
  expiryHours: 24,
  dataDir: config.dataDir,
};

export function publicUploadLimits() {
  return { max_file_bytes: uploadConfig.maxFileBytes, chunk_bytes: uploadConfig.chunkBytes, max_parallel_chunks: 2,
    max_active_uploads: uploadConfig.maxActivePerUser, expires_after_hours: uploadConfig.expiryHours,
    legacy_max_file_bytes: uploadConfig.legacyMaxBytes };
}
