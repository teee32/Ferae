CREATE TABLE pdf_source_cache (
  revision_id uuid PRIMARY KEY REFERENCES document_revisions(id) ON DELETE CASCADE,
  source_hash text NOT NULL,
  source_id text NOT NULL,
  engine_version text NOT NULL,
  page_count integer NOT NULL CHECK (page_count BETWEEN 1 AND 10000),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE pdf_page_cache (
  revision_id uuid NOT NULL REFERENCES document_revisions(id) ON DELETE CASCADE,
  page integer NOT NULL CHECK (page > 0),
  source_hash text NOT NULL,
  engine_version text NOT NULL,
  page_text jsonb NOT NULL,
  image_path text NOT NULL,
  byte_size bigint NOT NULL CHECK (byte_size > 0),
  accessed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (revision_id, page)
);
CREATE INDEX pdf_page_cache_accessed ON pdf_page_cache(accessed_at);

CREATE TABLE pdf_render_requests (
  id uuid PRIMARY KEY,
  revision_id uuid NOT NULL REFERENCES document_revisions(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  page integer NOT NULL CHECK (page >= 0),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed')),
  lease_owner uuid,
  lease_until timestamptz,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (revision_id, page)
);
CREATE INDEX pdf_render_requests_queue ON pdf_render_requests(status, lease_until, created_at);

CREATE TABLE pdf_index_pages (
  job_id uuid NOT NULL REFERENCES research_jobs(id) ON DELETE CASCADE,
  revision_id uuid NOT NULL REFERENCES document_revisions(id) ON DELETE CASCADE,
  source_hash text NOT NULL,
  engine_version text NOT NULL,
  page integer NOT NULL CHECK (page > 0),
  block_count integer NOT NULL,
  text_bytes integer NOT NULL,
  fingerprint text NOT NULL,
  PRIMARY KEY (job_id, page)
);
CREATE TABLE pdf_index_blocks (
  job_id uuid NOT NULL REFERENCES research_jobs(id) ON DELETE CASCADE,
  page integer NOT NULL,
  page_ordinal integer NOT NULL,
  id uuid NOT NULL,
  ordinal integer NOT NULL,
  text text NOT NULL,
  normalized_text text NOT NULL,
  tokenized_text text NOT NULL,
  heading text NOT NULL,
  locator jsonb NOT NULL,
  content_hash text NOT NULL,
  PRIMARY KEY (job_id, page, page_ordinal),
  FOREIGN KEY (job_id, page) REFERENCES pdf_index_pages(job_id, page) ON DELETE CASCADE
);
