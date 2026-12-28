-- Disposable derived images, keyed to immutable source and rendered revisions.
CREATE TABLE document_covers (
  revision_id uuid NOT NULL REFERENCES document_revisions(id) ON DELETE CASCADE,
  rendered_revision_id uuid NOT NULL REFERENCES document_revisions(id) ON DELETE CASCADE,
  generator_version text NOT NULL,
  status text NOT NULL CHECK(status IN ('pending','generating','ready','unavailable','failed')),
  image bytea CHECK(octet_length(image) <= 2097152),
  error text,
  attempt uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(revision_id,rendered_revision_id,generator_version)
);
