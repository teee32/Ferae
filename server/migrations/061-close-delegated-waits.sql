-- A suspended approval has no worker, live step or dispatched child. Kill
-- these waits on demotion or explicit revocation. Running work keeps its
-- lease protocol, including the existing cancellation and late-result fences.
CREATE INDEX delegated_workflow_waits ON research_jobs ((payload->>'external_client_id'))
  WHERE kind='workflow' AND status='queued' AND payload ? 'external_client_id';

CREATE FUNCTION close_delegated_waits() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  WITH waiting AS (
    SELECT id FROM research_jobs
    WHERE kind='workflow' AND status='queued' AND payload ? 'external_client_id'
      AND payload->>'external_client_id'=NEW.id::text AND user_id=NEW.user_id AND project_id=NEW.project_id
      AND progress->>'stage' IN ('paused','waiting_approval')
    FOR UPDATE SKIP LOCKED
  )
  UPDATE research_jobs j SET status='cancelled',cancel_requested=true,
    error_code='external_denied',progress='{"stage":"cancelled"}',updated_at=clock_timestamp()
    FROM waiting w WHERE j.id=w.id;
  RETURN NULL;
END $$;
CREATE TRIGGER close_revoked_workflow_waits AFTER UPDATE OF revoked_at ON external_clients
  FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
  EXECUTE FUNCTION close_delegated_waits();

-- Pre-upgrade paused jobs also wake once to reconcile an expired grant.
UPDATE research_jobs j SET available_at=least(c.expires_at,coalesce(c.revoked_at,c.expires_at))
  FROM external_clients c
  WHERE j.kind='workflow' AND j.status='queued' AND j.payload ? 'external_client_id'
    AND j.payload->>'external_client_id'=c.id::text AND j.user_id=c.user_id AND j.project_id=c.project_id
    AND j.progress->>'stage' IN ('paused','waiting_approval') AND j.available_at='infinity';
