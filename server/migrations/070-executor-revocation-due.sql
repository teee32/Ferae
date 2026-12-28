-- Supplement 068 for Workbench reservations and Platform plugin dispatches.
-- A rejected result alone is not a reason to send a cancellation. Keep the
-- existing retry deadline (including a lost acknowledgement) when present.
UPDATE executor_runs x
SET cancel_due_at=CASE
  WHEN x.last_checked_at IS NULL OR x.last_checked_at<=j.updated_at THEN j.updated_at
  ELSE x.last_checked_at + least(interval '5 minutes',
    interval '5 seconds' + (x.last_checked_at-j.updated_at)) END
FROM research_jobs j
WHERE j.id=x.job_id AND j.queue='external' AND j.status='failed'
  AND x.dispatched_at IS NOT NULL AND x.cancel_sent_at IS NULL AND x.cancel_due_at IS NULL
  AND (j.cancel_requested
    OR (j.error_code='tool_unavailable' AND EXISTS (SELECT 1 FROM local_execution_reservations r WHERE r.job_id=j.id))
    OR (j.error_code='plugin_not_enabled' AND EXISTS (SELECT 1 FROM plugin_frontend_runs f WHERE f.job_id=j.id)));

CREATE FUNCTION schedule_executor_revocation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.cancel_requested
    OR (NEW.error_code='tool_unavailable' AND EXISTS (SELECT 1 FROM local_execution_reservations r WHERE r.job_id=NEW.id))
    OR (NEW.error_code='plugin_not_enabled' AND EXISTS (SELECT 1 FROM plugin_frontend_runs f WHERE f.job_id=NEW.id))
  THEN
    UPDATE executor_runs SET cancel_due_at=NEW.updated_at
      WHERE job_id=NEW.id AND dispatched_at IS NOT NULL AND cancel_sent_at IS NULL AND cancel_due_at IS NULL;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER schedule_executor_revocation AFTER UPDATE OF status,cancel_requested ON research_jobs FOR EACH ROW
  WHEN (NEW.queue='external' AND NEW.status='failed'
    AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.cancel_requested IS DISTINCT FROM OLD.cancel_requested)
    AND (NEW.cancel_requested OR NEW.error_code IN ('tool_unavailable','plugin_not_enabled')))
  EXECUTE FUNCTION schedule_executor_revocation();
