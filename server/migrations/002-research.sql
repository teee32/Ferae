CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE research_jobs (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('parse','compile','embed','thought_tree','summary','translation','concepts','vibe','suggestions')),
  document_id uuid REFERENCES documents(id) ON DELETE CASCADE,
  revision_id uuid REFERENCES document_revisions(id) ON DELETE CASCADE,
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  provider_id uuid,
  provider_revision_id uuid,
  embedding_provider_id uuid,
  embedding_revision_id uuid,
  payload jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','waiting_authorization','running','succeeded','failed','cancelled')),
  progress jsonb NOT NULL DEFAULT '{}',
  result jsonb,
  error_code text,
  error text,
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_owner uuid,
  lease_until timestamptz,
  cancel_requested boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX research_jobs_claim ON research_jobs(status,available_at,created_at);
CREATE INDEX research_jobs_user ON research_jobs(user_id,created_at DESC);
CREATE UNIQUE INDEX research_jobs_active_parse ON research_jobs(revision_id,kind)
  WHERE kind='parse' AND status IN ('queued','running','waiting_authorization');

CREATE TABLE research_job_attempts (
  id bigserial PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES research_jobs(id) ON DELETE CASCADE,
  attempt integer NOT NULL,
  lease_owner uuid NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status text NOT NULL DEFAULT 'running',
  error_code text,
  UNIQUE(job_id,attempt)
);

CREATE TABLE source_blocks (
  id uuid PRIMARY KEY,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  revision_id uuid NOT NULL REFERENCES document_revisions(id) ON DELETE CASCADE,
  ordinal integer NOT NULL,
  text text NOT NULL,
  normalized_text text NOT NULL,
  search_vector tsvector NOT NULL,
  heading text NOT NULL DEFAULT '',
  locator jsonb NOT NULL,
  content_hash text NOT NULL,
  parser_version text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(revision_id,ordinal)
);
CREATE INDEX source_blocks_revision ON source_blocks(revision_id);
CREATE INDEX source_blocks_fts ON source_blocks USING gin(search_vector);
CREATE INDEX source_blocks_cjk ON source_blocks USING gin(normalized_text gin_trgm_ops);

CREATE TABLE document_indexes (
  revision_id uuid PRIMARY KEY REFERENCES document_revisions(id) ON DELETE CASCADE,
  parser_version text NOT NULL,
  fingerprint text NOT NULL,
  block_count integer NOT NULL,
  warnings jsonb NOT NULL DEFAULT '[]',
  indexed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE embedding_spaces (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  fingerprint text NOT NULL,
  provider_id uuid NOT NULL,
  provider_revision_id uuid NOT NULL,
  model text NOT NULL,
  dimensions integer NOT NULL CHECK(dimensions > 0 AND dimensions <= 8192),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(workspace_id,fingerprint,dimensions)
);
CREATE TABLE source_embeddings (
  space_id uuid NOT NULL REFERENCES embedding_spaces(id) ON DELETE CASCADE,
  block_id uuid NOT NULL REFERENCES source_blocks(id) ON DELETE CASCADE,
  content_hash text NOT NULL,
  embedding vector NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(space_id,block_id)
);

CREATE TABLE analysis_artifacts (
  id uuid PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES research_jobs(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  revision_id uuid NOT NULL REFERENCES document_revisions(id) ON DELETE CASCADE,
  kind text NOT NULL,
  source_fingerprint text NOT NULL,
  provider_revision_id uuid NOT NULL,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(job_id,kind)
);

CREATE TABLE analysis_fragments (
  job_id uuid NOT NULL REFERENCES research_jobs(id) ON DELETE CASCADE,
  fragment_key text NOT NULL,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(job_id,fragment_key)
);

CREATE TABLE research_conversations (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id uuid REFERENCES projects(id) ON DELETE SET NULL,
  question text NOT NULL,
  answer text NOT NULL,
  citations jsonb NOT NULL,
  provider_revision_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE research_suggestions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  job_id uuid NOT NULL REFERENCES research_jobs(id) ON DELETE CASCADE,
  title text NOT NULL,
  reason text NOT NULL,
  action jsonb NOT NULL,
  evidence jsonb NOT NULL,
  dismissed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE latex_compilations (
  revision_id uuid PRIMARY KEY REFERENCES document_revisions(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  main_file text NOT NULL,
  pdf_revision_id uuid REFERENCES document_revisions(id) ON DELETE SET NULL,
  synctex_path text,
  status text NOT NULL CHECK(status IN ('running','succeeded','failed')),
  log text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);
