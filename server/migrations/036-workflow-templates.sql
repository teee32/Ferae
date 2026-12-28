-- Stop older consumers before starting workers that accept workflow jobs.
-- Extend the installed checks, preserving additional kinds from the host.
DO $$
DECLARE job_check text; document_check text;
BEGIN
  SELECT pg_get_expr(conbin,conrelid) INTO STRICT job_check FROM pg_constraint
    WHERE conrelid='research_jobs'::regclass AND conname='research_jobs_kind_check';
  SELECT pg_get_expr(conbin,conrelid) INTO STRICT document_check FROM pg_constraint
    WHERE conrelid='documents'::regclass AND conname='documents_format_check';
  ALTER TABLE research_jobs DROP CONSTRAINT research_jobs_kind_check;
  EXECUTE format('ALTER TABLE research_jobs ADD CONSTRAINT research_jobs_kind_check CHECK ((%s) OR kind=''workflow'')',job_check);
  ALTER TABLE documents DROP CONSTRAINT documents_format_check;
  EXECUTE format('ALTER TABLE documents ADD CONSTRAINT documents_format_check CHECK ((%s) OR format=''csv'')',document_check);
END $$;

-- Append only. Concurrent writers of the same next version race on the PK.
CREATE TABLE workflow_template_versions (
  id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  steps jsonb NOT NULL CHECK (jsonb_typeof(steps) = 'array'),
  source_job_id uuid REFERENCES research_jobs(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, version)
);
CREATE INDEX workflow_templates_by_owner ON workflow_template_versions(project_id,user_id,id,version DESC);
CREATE INDEX workflow_jobs_by_owner ON research_jobs(user_id,created_at DESC) WHERE kind IN ('workflow','research_task');
