-- The document row serializes changes to boundaries, proposals and the head.
CREATE TABLE edit_boundaries (
  id uuid PRIMARY KEY,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  revision_id uuid NOT NULL REFERENCES document_revisions(id) ON DELETE CASCADE,
  job_id uuid REFERENCES research_jobs(id) ON DELETE CASCADE,
  path text NOT NULL,
  kind text NOT NULL,
  object_id text NOT NULL,
  anchor jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX edit_boundaries_document ON edit_boundaries(document_id);

CREATE TABLE edit_proposals (
  id uuid PRIMARY KEY,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  revision_id uuid NOT NULL REFERENCES document_revisions(id) ON DELETE CASCADE,
  job_id uuid UNIQUE REFERENCES research_jobs(id) ON DELETE CASCADE,
  groups jsonb NOT NULL,
  accepted_groups text[],
  applied_revision_id uuid REFERENCES document_revisions(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((accepted_groups IS NULL) = (applied_revision_id IS NULL))
);
CREATE INDEX edit_proposals_document ON edit_proposals(document_id,created_at DESC);
