-- An operator can rename a tool or increase its version to change a
-- deployment. Never repoint an outstanding approval or a lost receipt.
-- The broker target, command and environment UUID stay out of public pins.
CREATE TABLE executor_bindings (
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  tool text NOT NULL, version text NOT NULL, environment text NOT NULL,
  environment_id uuid NOT NULL,
  configuration_hash text NOT NULL CHECK (configuration_hash ~ '^[a-f0-9]{64}$'),
  registered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id,project_id,tool,version,environment)
);
-- A binding can be registered before its private connection is attached.
-- Its identity remains reserved after the connection is disabled or removed.
ALTER TABLE executor_runs ADD COLUMN environment_id uuid;
ALTER TABLE executor_runs ADD COLUMN binding_recorded boolean NOT NULL DEFAULT false;
ALTER TABLE executor_runs ALTER COLUMN binding_recorded SET DEFAULT true;
ALTER TABLE run_approvals ADD COLUMN environment_id uuid;
