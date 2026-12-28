-- Poll only unacknowledged remote stops. A successful run normally has
-- dispatched_at set and cancel_sent_at NULL forever. Neither column on its
-- own can distinguish those receipts from a lost cancellation response.
ALTER TABLE executor_runs ADD COLUMN cancel_due_at timestamptz;

-- Honor an existing backoff when upgrading a live queue. Undelivered jobs
-- have no remote work to stop. A result rejected at publication is final.
UPDATE executor_runs AS x SET cancel_due_at =
  CASE WHEN x.last_checked_at IS NULL OR x.last_checked_at<=j.updated_at THEN j.updated_at
       ELSE x.last_checked_at + least(interval '5 minutes',
         interval '5 seconds' + (x.last_checked_at-j.updated_at)) END
FROM research_jobs AS j
WHERE j.id=x.job_id AND j.queue='external' AND x.dispatched_at IS NOT NULL AND x.cancel_sent_at IS NULL
  AND (j.status='cancelled' OR (j.status='failed' AND
    (j.error_code IN ('access_changed','approval_required','approval_changed','knowledge_changed')
      OR j.progress->>'stage'='dispatch_refused')));

CREATE INDEX executor_cancel_due ON executor_runs(cancel_due_at,job_id) WHERE cancel_due_at IS NOT NULL;

-- Every cancellation path already serializes on the parent job. Record
-- intent there, including parent-workflow and pre-upgrade worker writes.
CREATE FUNCTION schedule_executor_cancel() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE executor_runs SET cancel_due_at=NEW.updated_at
    WHERE job_id=NEW.id AND dispatched_at IS NOT NULL AND cancel_sent_at IS NULL;
  RETURN NULL;
END;
$$;
CREATE TRIGGER schedule_executor_cancel AFTER UPDATE OF status ON research_jobs FOR EACH ROW
  WHEN (NEW.queue='external' AND NEW.status IS DISTINCT FROM OLD.status AND (
    NEW.status='cancelled' OR (NEW.status='failed' AND
      (NEW.error_code IN ('access_changed','approval_required','approval_changed','knowledge_changed')
        OR NEW.progress->>'stage'='dispatch_refused'))))
  EXECUTE FUNCTION schedule_executor_cancel();
