-- Policy changes and publication take the same per-project advisory lock.
-- Every proposed replacement is a separate row, never an in-place rule edit.
CREATE TABLE project_constraints (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  latest integer NOT NULL DEFAULT 0 CHECK (latest >= 0),
  UNIQUE (project_id, id)
);
CREATE TABLE constraint_revisions (
  project_id uuid NOT NULL,
  constraint_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  title text NOT NULL,
  rule jsonb NOT NULL CHECK (jsonb_typeof(rule)='object'),
  author_id uuid NOT NULL REFERENCES users,
  client_id uuid REFERENCES external_clients,
  status text NOT NULL CHECK (status IN ('draft','proposed','active','superseded','disabled','rejected')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (constraint_id,revision),
  FOREIGN KEY(project_id,constraint_id) REFERENCES project_constraints(project_id,id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX constraint_active ON constraint_revisions (project_id,constraint_id) WHERE status='active';
CREATE TABLE constraint_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  constraint_id uuid NOT NULL,
  revision integer NOT NULL,
  actor_id uuid NOT NULL REFERENCES users,
  client_id uuid REFERENCES external_clients,
  action text NOT NULL,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(constraint_id,revision) REFERENCES constraint_revisions ON DELETE CASCADE
);
CREATE INDEX constraint_history ON constraint_events (constraint_id,revision,id);
-- Receipts attest to the precise rules checked for each immutable published version.
-- Never store prompts, credentials, or user file content in this record.
CREATE TABLE version_checks (
  version_id uuid PRIMARY KEY REFERENCES work_versions ON DELETE CASCADE,
  checks jsonb NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
