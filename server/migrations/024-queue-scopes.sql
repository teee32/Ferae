-- Scheduling hints only. Do not widen a document's ACL or add linked project
-- IDs to the public job projection. Capture the oldest readable link once.
CREATE TABLE queue_document_scopes (
  job_id uuid PRIMARY KEY REFERENCES research_jobs ON DELETE CASCADE,
  scope_id uuid NOT NULL
);

CREATE FUNCTION queue_document_scope(doc uuid, actor uuid, workspace uuid)
RETURNS SETOF uuid LANGUAGE sql STABLE AS $$
  SELECT pd.project_id FROM project_documents pd JOIN projects p ON p.id=pd.project_id
  WHERE pd.document_id=doc AND p.workspace_id=workspace
    AND (p.owner_id=actor OR p.visibility='workspace' OR EXISTS(
      SELECT 1 FROM project_members pm WHERE pm.project_id=p.id AND pm.user_id=actor))
  ORDER BY pd.created_at,pd.project_id LIMIT 1
$$;

CREATE FUNCTION bind_queue_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO queue_document_scopes(job_id,scope_id)
    SELECT NEW.id,scope FROM queue_document_scope(NEW.document_id,NEW.user_id,NEW.workspace_id) scope;
  RETURN NEW;
END $$;
CREATE TRIGGER bind_queue_scope AFTER INSERT ON research_jobs
  FOR EACH ROW WHEN (NEW.project_id IS NULL AND NEW.document_id IS NOT NULL)
  EXECUTE FUNCTION bind_queue_scope();

INSERT INTO queue_document_scopes(job_id,scope_id)
  SELECT j.id,scope FROM research_jobs j
  CROSS JOIN LATERAL queue_document_scope(j.document_id,j.user_id,j.workspace_id) scope
  WHERE j.project_id IS NULL AND j.document_id IS NOT NULL
    AND j.status IN ('queued','running','waiting_authorization');

-- Older stopped jobs may be retried after upgrading. Preserve their last
-- recorded outcome even when they predate the cursor trigger.
INSERT INTO job_outcomes(job_id,cursor,status,error_code,recorded_at)
  SELECT id,event_cursor,status,error_code,updated_at FROM research_jobs
  WHERE status IN ('failed','cancelled') ON CONFLICT DO NOTHING;
