export interface SourceLocator {
  type: 'pdf' | 'epub' | 'markdown' | 'tex';
  revision_id?: string;
  page?: number;
  rects?: number[][];
  href?: string;
  cfi?: string;
  path?: string;
  start?: number;
  end?: number;
  start_line?: number;
  end_line?: number;
  quote: string;
}

export interface ParsedBlock {
  text: string;
  heading: string;
  locator: SourceLocator;
}

export interface SourceBlock extends ParsedBlock {
  id: string;
  document_id: string;
  revision_id: string;
  ordinal: number;
  content_hash: string;
  title?: string;
}

export interface Revision {
  id: string;
  document_id: string;
  hash: string;
  filename: string;
  mime: string;
  storage_path: string;
  byte_size: string;
  parse_status: string;
  format: string;
  current_revision_id: string;
}

export type JobKind = 'parse' | 'compile' | 'embed' | 'thought_tree' | 'summary' | 'translation' | 'concepts' | 'vibe' | 'suggestions' | 'dictionary' | 'sentence_analysis' | 'passage_explanation' | 'reading_brief' | 'reading_path' | 'index_enrichment' | 'research_task' | 'external_run' | 'workflow' | 'agent_task';
export type JobStatus = 'queued' | 'waiting_authorization' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface ResearchJob {
  parent_workflow_id?: string | null;
  created_at?: string;
  id: string;
  user_id: string;
  workspace_id: string;
  kind: JobKind;
  queue?: 'batch' | 'interactive' | 'external' | 'agent';
  event_cursor?: string;
  document_id: string | null;
  revision_id: string | null;
  project_id: string | null;
  provider_id: string | null;
  provider_revision_id: string | null;
  embedding_provider_id: string | null;
  embedding_revision_id: string | null;
  payload: Record<string, unknown>;
  progress?: Record<string, unknown>;
  status: JobStatus;
  processing_plan?: import('../processing/context.js').ProcessingPlan | null;
  attempts: number;
  lease_owner: string | null;
  cancel_requested: boolean;
}

export interface SearchHit extends SourceBlock {
  source_block_id: string;
  title: string;
  score: number;
  source: 'document' | 'annotation';
}

export interface Evidence {
  source_block_id: string;
  document_id: string;
  revision_id: string;
  quote: string;
  locator: SourceLocator;
}

export interface WorkerContext {
  signal: AbortSignal;
  checkpoint: (progress: Record<string, unknown>) => Promise<void>;
  assertActive: (client?: import('../db.js').PoolClient) => Promise<void>;
  /** Supplied by the durable worker for a complete, top-level publication. */
  completeSource?: (client: import('../db.js').PoolClient, result: unknown) => Promise<void>;
}
