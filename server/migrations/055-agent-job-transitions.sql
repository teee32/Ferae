-- Older generic /jobs handlers know nothing about the agent task, budget,
-- event cursor or cancellation outbox. Never let them cancel or requeue just
-- the research_jobs row. V2 updates both rows in the same transaction, in
-- different orders on cancellation and retry, so check their final state.
CREATE FUNCTION check_agent_job_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM research_jobs j LEFT JOIN agent_tasks t ON t.job_id=j.id
    WHERE j.id=NEW.id AND j.queue='agent' AND (
      t.job_id IS NULL OR
      j.cancel_requested IS DISTINCT FROM (j.status='cancelled') OR
      (j.status='cancelled') IS DISTINCT FROM (t.phase='cancelled') OR
      (j.status='queued' AND t.phase IN ('failed','succeeded'))
    )
  ) THEN
    RAISE EXCEPTION 'Use the agent group action to cancel or retry this job'
      USING ERRCODE='23514', CONSTRAINT='agent_job_transition';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER agent_job_transition
  AFTER UPDATE OF status,cancel_requested ON research_jobs
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.queue='agent' AND (
    NEW.cancel_requested IS DISTINCT FROM OLD.cancel_requested OR
    (NEW.status='cancelled' AND OLD.status<>'cancelled') OR
    (NEW.status='queued' AND OLD.status IN ('failed','cancelled','succeeded'))
  ))
  EXECUTE FUNCTION check_agent_job_transition();
