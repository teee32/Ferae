-- A dispatch reservation is not proof of remote execution. Counts predating
-- this migration stay unknown, including a submit that lost its response.
ALTER TABLE executor_runs ADD COLUMN submit_reservations integer;
ALTER TABLE executor_runs ALTER COLUMN submit_reservations SET DEFAULT 0;
CREATE INDEX executor_candidates ON research_jobs
  ((payload->>'environment'),(payload->>'tool'),(payload->>'version'),available_at)
  WHERE queue='external' AND status IN ('queued','running');
CREATE INDEX executor_cancellations ON research_jobs(updated_at)
  WHERE queue='external' AND status='cancelled';
CREATE INDEX executor_project_history ON research_jobs(project_id,created_at DESC,id DESC)
  WHERE kind='external_run';
