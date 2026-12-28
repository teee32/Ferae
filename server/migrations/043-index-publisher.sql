-- Bind only new source publications. Legacy indexes have no inferred publisher.
-- If the job disappears, retain a tombstone, never fall back to a different user.
CREATE TABLE document_index_publishers (
  revision_id uuid PRIMARY KEY REFERENCES document_indexes(revision_id) ON DELETE CASCADE,
  publish_job_id uuid REFERENCES research_jobs(id) ON DELETE SET NULL,
  source_fingerprint text NOT NULL,
  indexed_at timestamptz NOT NULL
);
CREATE INDEX document_index_publishers_job ON document_index_publishers(publish_job_id) WHERE publish_job_id IS NOT NULL;
