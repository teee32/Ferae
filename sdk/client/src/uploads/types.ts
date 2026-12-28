import type { operations } from '../generated-api.js';

export type UploadCapabilities = operations['get_uploads_capabilities']['responses'][200]['content']['application/json'];
export type UploadSession = operations['get_uploads__id']['responses'][200]['content']['application/json'];
export type UploadResult = NonNullable<UploadSession['result']>;

export interface UploadTarget { import_item_id?: string; project_id?: string; document_id?: string }
export interface FileDigest { sha256: string; chunks: string[] }
export type UploadStage = 'checking' | 'uploading' | 'paused' | 'needs_file' | 'assembling' | 'completed' | 'error' | 'cancelling' | 'cancelled' | 'expired';
export interface UploadEntry {
  key: string;
  filename: string;
  byteSize: number;
  stage: UploadStage;
  checkedBytes: number;
  receivedBytes: number;
  session: UploadSession | null;
  error: string | null;
  hasFile: boolean;
  target: UploadTarget;
}
export interface UploadSnapshot {
  entries: UploadEntry[];
  capabilities: UploadCapabilities | null;
  loading: boolean;
  error: string | null;
}
