ALTER TABLE documents DROP CONSTRAINT documents_format_check;
ALTER TABLE documents ADD CONSTRAINT documents_format_check CHECK (format IN ('pdf','epub','markdown','latex','office'));

-- Office originals remain current revisions; the derived PDF is independently immutable.
CREATE TABLE document_derivatives (
  source_revision_id uuid NOT NULL REFERENCES document_revisions(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('office_pdf')),
  revision_id uuid NOT NULL REFERENCES document_revisions(id) ON DELETE CASCADE,
  tool_version text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_revision_id, kind),
  CHECK (source_revision_id <> revision_id)
);
CREATE INDEX document_derivatives_pdf ON document_derivatives(revision_id);

CREATE TABLE visual_readings (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  source_revision_id uuid NOT NULL REFERENCES document_revisions(id) ON DELETE CASCADE,
  pdf_revision_id uuid NOT NULL REFERENCES document_revisions(id) ON DELETE CASCADE,
  provider_revision_id uuid NOT NULL,
  request_key text NOT NULL,
  request_hash text NOT NULL,
  status text NOT NULL CHECK(status IN ('running','succeeded','failed')),
  pages jsonb NOT NULL,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(user_id,request_key)
);
