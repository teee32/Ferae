-- Returning to a project must not revive an approval from a prior grant.
-- This also covers an approval made by a manager whose access changes.
CREATE INDEX active_run_approvals_by_user ON run_approvals(user_id,project_id)
  WHERE status IN ('pending','approved');
CREATE INDEX active_run_approvals_by_client ON run_approvals(client_id)
  WHERE client_id IS NOT NULL AND status IN ('pending','approved');
CREATE INDEX approved_by_actor ON run_approval_events(actor_id,approval_id) WHERE action='approve';

CREATE FUNCTION revoke_run_approvals() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  pid uuid;
  uid uuid;
  cid uuid;
BEGIN
  IF TG_TABLE_NAME = 'project_members' THEN
    pid := OLD.project_id;
    uid := OLD.user_id;
  ELSIF TG_TABLE_NAME = 'projects' THEN
    pid := OLD.id;
  ELSIF TG_TABLE_NAME = 'users' THEN
    uid := OLD.id;
  ELSIF TG_TABLE_NAME = 'external_clients' THEN
    cid := OLD.id;
    pid := OLD.project_id;
  END IF;

  WITH revoked AS (
    UPDATE run_approvals a SET status='revoked'
    WHERE status IN ('pending','approved')
      AND (cid IS NULL OR client_id=cid)
      AND (pid IS NULL OR project_id=pid)
      AND (uid IS NULL OR a.user_id=uid OR EXISTS (
        SELECT FROM run_approval_events e
        WHERE e.approval_id=a.id AND e.actor_id=uid AND e.action='approve'
      ))
    RETURNING id,user_id
  )
  -- policy_revoke means actor_id is the affected principal, not a manual
  -- decision by that principal. Explicit client revocation has its own audit.
  INSERT INTO run_approval_events(approval_id,actor_id,action,reason)
    SELECT id,coalesce(uid,user_id),'policy_revoke','权限或项目状态已改变，原申请与批准已失效'
    FROM revoked;
  RETURN NULL;
END $$;

CREATE TRIGGER revoke_approvals_member_delete AFTER DELETE ON project_members
  FOR EACH ROW EXECUTE FUNCTION revoke_run_approvals();
CREATE TRIGGER revoke_approvals_member_role AFTER UPDATE OF role ON project_members
  FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role) EXECUTE FUNCTION revoke_run_approvals();
CREATE TRIGGER revoke_approvals_account AFTER UPDATE OF active,role,workspace_id ON users
  FOR EACH ROW WHEN (NOT NEW.active OR OLD.role<>NEW.role OR OLD.workspace_id<>NEW.workspace_id)
  EXECUTE FUNCTION revoke_run_approvals();
CREATE TRIGGER revoke_approvals_project AFTER UPDATE OF status,visibility,owner_id ON projects
  FOR EACH ROW WHEN (NEW.status='archived' OR OLD.visibility<>NEW.visibility OR OLD.owner_id<>NEW.owner_id)
  EXECUTE FUNCTION revoke_run_approvals();
CREATE TRIGGER revoke_approvals_external AFTER UPDATE OF revoked_at ON external_clients
  FOR EACH ROW WHEN (NEW.revoked_at IS NOT NULL AND OLD.revoked_at IS NULL) EXECUTE FUNCTION revoke_run_approvals();
