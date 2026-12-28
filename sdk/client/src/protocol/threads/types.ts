import type { operations } from '../../generated-api.js';

export type ThreadDetail = operations['get_threads__id']['responses'][200]['content']['application/json'];
export type ResearchThread = ThreadDetail['thread'];
export type ThreadMessage = ThreadDetail['messages'][number];

type TurnBody = operations['post_threads__id_messages']['requestBody']['content']['application/json'];
export type MessageInput = Pick<TurnBody, 'question' | 'query_mode' | 'provider_id' | 'embedding_provider_id'
  | 'document_ids' | 'retrieval_mode' | 'memory'>;
type SettingsBody = operations['patch_threads__id']['requestBody']['content']['application/json'];
export type ThreadSettings = Pick<SettingsBody, 'title' | 'provider_id' | 'embedding_provider_id'
  | 'document_ids' | 'retrieval_mode' | 'auto_compact' | 'compact_threshold'>;

export interface PendingTurn {
  readonly key: string;
  readonly kind: 'message' | 'compaction';
  readonly retryOf?: string;
}

export interface ThreadSnapshot {
  readonly detail: ThreadDetail | null;
  readonly draft: string;
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly loading: boolean;
  readonly busy: boolean;
  readonly closed: boolean;
  readonly error: string | null;
  readonly draftError: string | null;
  readonly conflict: ResearchThread | null;
  /** A write may have committed. Poll first and only replay after user confirmation. */
  readonly pending: PendingTurn | null;
  /** History and prepended pages are not new arrivals. */
  readonly enteredIds: readonly string[];
}
