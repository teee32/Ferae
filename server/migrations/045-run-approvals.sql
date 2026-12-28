-- Tokens may only emit explicitly allowed types (deny-by-default on upgrade).
ALTER TABLE external_clients ADD COLUMN output_kinds text[] NOT NULL DEFAULT '{}';
CREATE TABLE run_approvals (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users,
  client_id uuid REFERENCES external_clients,
  operation jsonb NOT NULL CHECK (jsonb_typeof(operation)='object'),
  checks jsonb NOT NULL CHECK (jsonb_typeof(checks)='array'),
  status text NOT NULL CHECK (status IN ('pending','approved','rejected','revoked')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz,
  max_runs integer NOT NULL DEFAULT 1 CHECK (max_runs BETWEEN 1 AND 100),
  used_runs integer NOT NULL DEFAULT 0 CHECK (used_runs BETWEEN 0 AND max_runs),
  CHECK (status<>'approved' OR expires_at IS NOT NULL)
);
CREATE INDEX run_approvals_project ON run_approvals(project_id,created_at DESC);
CREATE TABLE run_approval_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  approval_id uuid NOT NULL REFERENCES run_approvals ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users,
  action text NOT NULL,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX approval_event_history ON run_approval_events(approval_id,id);
ALTER TABLE executor_runs ADD COLUMN approval_id uuid REFERENCES run_approvals;
CREATE INDEX executor_approval ON executor_runs(approval_id) WHERE approval_id IS NOT NULL;
