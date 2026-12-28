CREATE TABLE upload_sessions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id uuid,
  document_id uuid,
  base_revision_id uuid,
  result_document_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  filename text NOT NULL,
  format text NOT NULL,
  mime text NOT NULL,
  title text NOT NULL,
  metadata jsonb NOT NULL,
  byte_size bigint NOT NULL CHECK (byte_size > 0 AND byte_size <= 2147483648),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  chunk_bytes integer NOT NULL CHECK (chunk_bytes > 0),
  total_chunks integer NOT NULL CHECK (total_chunks > 0),
  reserved_bytes bigint NOT NULL CHECK (reserved_bytes >= 0),
  status text NOT NULL DEFAULT 'uploading' CHECK (status IN ('uploading','assembling','completed','failed','cancelled','expired')),
  idempotency_key text,
  request_fingerprint text NOT NULL,
  lease_owner uuid,
  lease_until timestamptz,
  result jsonb,
  error_code text,
  error_message text,
  cleaned_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  UNIQUE(user_id, idempotency_key)
);
CREATE INDEX upload_sessions_owner ON upload_sessions(user_id, created_at DESC);
CREATE INDEX upload_sessions_pending ON upload_sessions(status, lease_until, expires_at);

CREATE TABLE upload_chunks (
  upload_id uuid NOT NULL REFERENCES upload_sessions(id) ON DELETE CASCADE,
  index integer NOT NULL CHECK (index >= 0),
  byte_size integer NOT NULL CHECK (byte_size > 0),
  sha256 text NOT NULL,
  state text NOT NULL CHECK (state IN ('writing','ready')),
  attempt uuid NOT NULL,
  lease_until timestamptz,
  PRIMARY KEY (upload_id, index)
);
CREATE INDEX upload_chunks_writers ON upload_chunks(lease_until) WHERE state='writing';
