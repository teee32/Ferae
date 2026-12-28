-- The proposal stores a review candidate, never a second published document.
-- A successful review points at a sealed, ordinary project version.
CREATE TABLE agent_proposals (
  id uuid PRIMARY KEY,
  job_id uuid NOT NULL UNIQUE REFERENCES agent_tasks(job_id) ON DELETE CASCADE,
  base_id uuid NOT NULL REFERENCES work_versions,
  candidate text NOT NULL CHECK (octet_length(candidate) <= 524288),
  input_ids uuid[] NOT NULL,
  applied_id uuid UNIQUE REFERENCES work_versions,
  selection text[],
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((applied_id IS NULL) = (selection IS NULL))
);
CREATE TABLE agent_protection (
  artifact_id uuid PRIMARY KEY REFERENCES work_artifacts ON DELETE CASCADE,
  version_id uuid NOT NULL REFERENCES work_versions,
  revision integer NOT NULL DEFAULT 1,
  ranges jsonb NOT NULL CHECK (jsonb_typeof(ranges)='array'),
  author_id uuid NOT NULL REFERENCES users,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Only a trusted host can set this pin. No extra authority is encoded in
-- the public external-run payload or returned to other project observers.
CREATE TABLE plugin_frontend_runs (
  job_id uuid PRIMARY KEY REFERENCES executor_runs ON DELETE CASCADE,
  installation_id uuid NOT NULL REFERENCES plugin_installations,
  package_id uuid NOT NULL REFERENCES plugin_packages,
  grant_revision integer NOT NULL,
  sha256 text NOT NULL
);
CREATE INDEX plugin_frontend_by_install ON plugin_frontend_runs(installation_id,grant_revision);

-- Additional files retain the same run identity as the primary output.
-- Preserve the original one-to-one work_versions.run_id contract.
CREATE TABLE agent_outputs (
  job_id uuid NOT NULL REFERENCES agent_tasks(job_id) ON DELETE CASCADE,
  name text NOT NULL,
  version_id uuid UNIQUE NOT NULL REFERENCES work_versions ON DELETE CASCADE,
  PRIMARY KEY(job_id,name)
);
CREATE TABLE plugin_execution_receipts (
  job_id uuid NOT NULL REFERENCES agent_tasks(job_id) ON DELETE CASCADE,
  attempt integer NOT NULL CHECK (attempt > 0),
  installation_id uuid NOT NULL REFERENCES plugin_installations,
  package_id uuid NOT NULL REFERENCES plugin_packages,
  grant_revision integer NOT NULL,
  tool text NOT NULL,
  environment text NOT NULL,
  report jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(job_id,attempt)
);
