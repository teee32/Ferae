-- A delegated client can never outlive the account/project it is bound to.
-- Retain revoked identities with their runs, versions and audit trail.
CREATE TABLE external_clients (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users,
  label text NOT NULL CHECK(length(label) BETWEEN 1 AND 80),
  token_hash text NOT NULL UNIQUE,
  scopes text[] NOT NULL CHECK(cardinality(scopes) > 0),
  version_ids uuid[] NOT NULL DEFAULT '{}',
  tools jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(tools) = 'array'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CHECK(expires_at > created_at)
);
CREATE INDEX external_clients_by_project ON external_clients(project_id, user_id, created_at DESC);
CREATE INDEX external_clients_by_user ON external_clients(user_id) WHERE revoked_at IS NULL;

CREATE TABLE external_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  client_id uuid NOT NULL REFERENCES external_clients ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users,
  source text NOT NULL CHECK(source IN ('session','api','mcp','policy')),
  operation text NOT NULL,
  status text NOT NULL,
  input_version_ids uuid[] NOT NULL DEFAULT '{}',
  target_id uuid,
  request_hash text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX external_audit_by_client ON external_audit(client_id,id DESC);

ALTER TABLE executor_runs ADD COLUMN external_client_id uuid REFERENCES external_clients;
ALTER TABLE work_versions ADD COLUMN external_client_id uuid REFERENCES external_clients;
CREATE INDEX executor_runs_by_client ON executor_runs(external_client_id) WHERE external_client_id IS NOT NULL;
CREATE INDEX work_versions_by_client ON work_versions(external_client_id) WHERE external_client_id IS NOT NULL;

-- Removing an editor and adding them again must not resurrect a delegated token.
-- No per-request polling or session shadowing.
CREATE FUNCTION revoke_external_delegation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  pid uuid;
  uid uuid;
BEGIN
  IF TG_TABLE_NAME = 'project_members' THEN
    pid := OLD.project_id;
    uid := OLD.user_id;
  ELSIF TG_TABLE_NAME = 'projects' THEN
    pid := OLD.id;
  ELSE
    uid := OLD.id;
  END IF;
  WITH revoked AS (
    UPDATE external_clients SET revoked_at=clock_timestamp()
    WHERE (pid IS NULL OR project_id=pid) AND (uid IS NULL OR user_id=uid)
      AND revoked_at IS NULL AND expires_at > clock_timestamp()
    RETURNING id,user_id
  )
  INSERT INTO external_audit(client_id,actor_id,source,operation,status)
    SELECT id,user_id,'policy','access_changed','revoked' FROM revoked;
  RETURN NULL;
END $$;
CREATE TRIGGER revoke_external_member_delete AFTER DELETE ON project_members
  FOR EACH ROW EXECUTE FUNCTION revoke_external_delegation();
CREATE TRIGGER revoke_external_member_role AFTER UPDATE OF role ON project_members
  FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role) EXECUTE FUNCTION revoke_external_delegation();
CREATE TRIGGER revoke_external_account AFTER UPDATE OF active,role,workspace_id ON users
  FOR EACH ROW WHEN (NOT NEW.active OR OLD.role<>NEW.role OR OLD.workspace_id<>NEW.workspace_id)
  EXECUTE FUNCTION revoke_external_delegation();
CREATE TRIGGER revoke_external_project AFTER UPDATE OF status,visibility,owner_id ON projects
  FOR EACH ROW WHEN (NEW.status='archived' OR OLD.visibility<>NEW.visibility OR OLD.owner_id<>NEW.owner_id)
  EXECUTE FUNCTION revoke_external_delegation();
