-- A bounded, reviewable delta, never a second source of file versions.
-- Snapshots and accepted content belong exclusively to work_versions.
CREATE TABLE external_edit_proposals (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES external_clients ON DELETE CASCADE,
  version_id uuid NOT NULL REFERENCES work_versions ON DELETE CASCADE,
  request_id text NOT NULL,
  operation_hash text NOT NULL,
  before_text text NOT NULL CHECK (char_length(before_text) BETWEEN 1 AND 24000),
  after_text text NOT NULL CHECK (char_length(after_text)<=24000 AND after_text<>before_text),
  rationale text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected')),
  reviewed_by uuid REFERENCES users,
  reviewed_at timestamptz,
  result_version_id uuid REFERENCES work_versions ON DELETE SET NULL,
  CHECK ((status='pending')=(reviewed_at IS NULL)),
  UNIQUE (client_id,request_id)
);
CREATE INDEX external_edits_project ON external_edit_proposals(project_id,status,created_at DESC);
CREATE INDEX external_edits_base ON external_edit_proposals(version_id);
