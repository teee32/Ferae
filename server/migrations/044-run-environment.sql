-- Snapshots are private. An operator may reuse an alias for a different machine.
-- No backfill from a current alias can establish an older job's original environment.
ALTER TABLE executor_runs ADD COLUMN bound_environment_id uuid;
CREATE INDEX executor_runs_environment ON executor_runs (bound_environment_id)
  WHERE bound_environment_id IS NOT NULL AND cancel_sent_at IS NULL;
