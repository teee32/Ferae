-- A partially rebuilt embedding index must never become queryable.
CREATE TABLE document_embedding_indexes (
  revision_id uuid NOT NULL REFERENCES document_revisions(id) ON DELETE CASCADE,
  space_id uuid NOT NULL REFERENCES embedding_spaces(id) ON DELETE CASCADE,
  source_fingerprint text NOT NULL,
  block_count integer NOT NULL,
  provider_revision_id uuid NOT NULL,
  completed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(revision_id,space_id)
);
