-- A workflow confirmation is a decision about one operation. If it dispatches
-- work, retain the admission link even while the child waits for an executor.
ALTER TABLE workflow_decisions
  ADD COLUMN revoked_at timestamptz,
  ADD COLUMN child_id uuid REFERENCES research_jobs(id) ON DELETE SET NULL,
  ADD COLUMN child_policy text,
  ADD CHECK (child_id IS NULL OR (action='approve' AND child_policy IS NOT NULL));
CREATE UNIQUE INDEX reviewed_child ON workflow_decisions(child_id) WHERE child_id IS NOT NULL;
CREATE INDEX live_workflow_review_by_actor ON workflow_decisions(actor_id,job_id)
  WHERE action='approve' AND revoked_at IS NULL;

-- A later membership restoration cannot restore an old confirmation. Retain
-- the original hash and decision time for the user's private history.
CREATE FUNCTION revoke_workflow_reviews() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  pid uuid;
  uid uuid;
BEGIN
  IF TG_TABLE_NAME='project_members' THEN
    pid := OLD.project_id;
    uid := OLD.user_id;
  ELSIF TG_TABLE_NAME='users' THEN
    uid := OLD.id;
  ELSE
    pid := OLD.id;
  END IF;

  UPDATE workflow_decisions d SET revoked_at=clock_timestamp()
    FROM research_jobs j
    WHERE j.id=d.job_id AND d.actor_id=j.user_id
      AND (pid IS NULL OR j.project_id=pid)
      AND (uid IS NULL OR d.actor_id=uid)
      AND d.action='approve' AND d.revoked_at IS NULL
      AND d.created_at>clock_timestamp()-interval '15 minutes'
      AND j.status IN ('queued','running','waiting_authorization');
  RETURN NULL;
END $$;

CREATE TRIGGER revoke_workflow_member_delete AFTER DELETE ON project_members
  FOR EACH ROW EXECUTE FUNCTION revoke_workflow_reviews();
CREATE TRIGGER revoke_workflow_member_role AFTER UPDATE OF role ON project_members
  FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role) EXECUTE FUNCTION revoke_workflow_reviews();
CREATE TRIGGER revoke_workflow_account AFTER UPDATE OF active,role,workspace_id ON users
  FOR EACH ROW WHEN (NOT NEW.active OR OLD.role<>NEW.role OR OLD.workspace_id<>NEW.workspace_id)
  EXECUTE FUNCTION revoke_workflow_reviews();
CREATE TRIGGER revoke_workflow_project AFTER UPDATE OF status,visibility,owner_id ON projects
  FOR EACH ROW WHEN (NEW.status='archived' OR OLD.visibility<>NEW.visibility OR OLD.owner_id<>NEW.owner_id)
  EXECUTE FUNCTION revoke_workflow_reviews();
