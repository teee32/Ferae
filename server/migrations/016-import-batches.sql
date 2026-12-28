CREATE TABLE import_batches (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id uuid,
  status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','cancelled')),
  idempotency_key text NOT NULL,
  request_fingerprint text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(user_id,idempotency_key)
);
CREATE INDEX import_batches_owner ON import_batches(user_id,created_at DESC,id);
CREATE TABLE import_batch_items (
  id uuid PRIMARY KEY,
  batch_id uuid NOT NULL REFERENCES import_batches(id) ON DELETE CASCADE,
  ordinal integer NOT NULL CHECK(ordinal>=0 AND ordinal<1000),
  filename text NOT NULL,
  byte_size bigint NOT NULL CHECK(byte_size>0 AND byte_size<=2147483648),
  sha256 text CHECK(sha256 ~ '^[a-f0-9]{64}$'),
  attempt integer NOT NULL DEFAULT 1 CHECK(attempt>0),
  cancelled boolean NOT NULL DEFAULT false,
  upload_id uuid REFERENCES upload_sessions(id) ON DELETE SET NULL,
  document_id uuid REFERENCES documents(id) ON DELETE SET NULL,
  revision_id uuid REFERENCES document_revisions(id) ON DELETE SET NULL,
  job_id uuid REFERENCES research_jobs(id) ON DELETE SET NULL,
  saved_at timestamptz,
  UNIQUE(batch_id,ordinal)
);
ALTER TABLE upload_sessions ADD COLUMN import_item_id uuid REFERENCES import_batch_items(id) ON DELETE SET NULL;
CREATE INDEX upload_import_item ON upload_sessions(import_item_id);
