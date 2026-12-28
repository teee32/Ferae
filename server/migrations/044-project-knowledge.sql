-- Project knowledge is reviewed text. A proposal never displaces a confirmed
-- revision until a manager approves it. Archival preserves the review trail.
CREATE TABLE knowledge_entries (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  head_version integer NOT NULL CHECK (head_version > 0),
  confirmed_version integer CHECK (confirmed_version BETWEEN 1 AND head_version),
  archived_at timestamptz,
  archived_by uuid REFERENCES users,
  CHECK ((archived_at IS NULL) = (archived_by IS NULL))
);
CREATE INDEX knowledge_entries_project ON knowledge_entries(project_id,id);

CREATE TABLE knowledge_revisions (
  entry_id uuid NOT NULL REFERENCES knowledge_entries ON DELETE CASCADE,
  version integer NOT NULL CHECK (version > 0),
  author_id uuid NOT NULL REFERENCES users,
  client_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  title text NOT NULL,
  content text NOT NULL,
  scope text NOT NULL,
  conflict text NOT NULL,
  expires_at timestamptz,
  sources jsonb NOT NULL CHECK (jsonb_typeof(sources)='array'),
  content_hash text NOT NULL,
  normalized_text text NOT NULL,
  search_vector tsvector NOT NULL,
  decision text CHECK (decision IN ('approved','rejected')),
  reviewed_by uuid REFERENCES users,
  reviewed_at timestamptz,
  review_note text,
  PRIMARY KEY(entry_id,version),
  CHECK ((decision IS NULL) = (reviewed_at IS NULL) AND (decision IS NULL) = (reviewed_by IS NULL))
);
ALTER TABLE knowledge_entries ADD FOREIGN KEY (id,head_version)
  REFERENCES knowledge_revisions(entry_id,version) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE knowledge_entries ADD FOREIGN KEY (id,confirmed_version)
  REFERENCES knowledge_revisions(entry_id,version) DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX knowledge_revisions_fts ON knowledge_revisions USING gin(search_vector);
CREATE INDEX knowledge_revisions_cjk ON knowledge_revisions USING gin(normalized_text gin_trgm_ops);

-- Reuse the existing endpoint/model/dimensions identity. Never embed project
-- text without an explicit indexing request and a current execution grant.
CREATE TABLE knowledge_embeddings (
  entry_id uuid NOT NULL,
  version integer NOT NULL,
  space_id uuid NOT NULL REFERENCES embedding_spaces ON DELETE CASCADE,
  content_hash text NOT NULL,
  embedding vector NOT NULL,
  indexed_by uuid NOT NULL REFERENCES users,
  provider_revision_id uuid NOT NULL,
  indexed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(entry_id,version,space_id),
  FOREIGN KEY(entry_id,version) REFERENCES knowledge_revisions ON DELETE CASCADE
);
