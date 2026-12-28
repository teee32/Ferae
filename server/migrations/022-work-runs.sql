-- Stop older consumers before upgrading the shared job queue.
ALTER TABLE research_jobs DROP CONSTRAINT research_jobs_kind_check;
ALTER TABLE research_jobs ADD CONSTRAINT research_jobs_kind_check CHECK (kind IN (
  'parse','compile','embed','thought_tree','summary','translation','concepts','vibe','suggestions',
  'dictionary','sentence_analysis','passage_explanation','reading_brief','reading_path','index_enrichment','research_task','external_run'
));
ALTER TABLE research_jobs DROP CONSTRAINT research_jobs_queue_check;
ALTER TABLE research_jobs ADD CONSTRAINT research_jobs_queue_check CHECK (
  (queue IN ('batch','interactive') AND kind<>'external_run') OR
  (queue='external' AND kind='external_run' AND project_id IS NOT NULL AND document_id IS NULL)
);
CREATE TABLE queue_turns (
  queue text NOT NULL, scope_id uuid NOT NULL, served_at timestamptz NOT NULL,
  PRIMARY KEY(queue,scope_id)
);

-- The latest checkpoint is the replay window. Keep stopped outcomes across retries.
ALTER TABLE research_jobs ADD COLUMN event_cursor bigint NOT NULL DEFAULT 1;
CREATE TABLE job_outcomes (
  job_id uuid REFERENCES research_jobs ON DELETE CASCADE,
  cursor bigint NOT NULL, status text NOT NULL, error_code text, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(job_id,cursor)
);
CREATE FUNCTION advance_job_cursor() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.event_cursor := OLD.event_cursor+1;
  IF NEW.status IN ('failed','cancelled','succeeded') AND NEW.status<>OLD.status THEN
    INSERT INTO job_outcomes(job_id,cursor,status,error_code) VALUES (NEW.id,NEW.event_cursor,NEW.status,NEW.error_code);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_cursor BEFORE UPDATE OF status, progress, result, error_code, error, cancel_requested ON research_jobs
  FOR EACH ROW EXECUTE FUNCTION advance_job_cursor();

-- Pending chunks and sealed bytes are disjoint by state, in the same pg_dump snapshot.
CREATE TABLE work_artifacts (
  id uuid PRIMARY KEY, project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  kind text NOT NULL, head_id uuid, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX work_artifacts_project ON work_artifacts(project_id,created_at DESC);
CREATE TABLE work_versions (
  id uuid PRIMARY KEY, artifact_id uuid NOT NULL REFERENCES work_artifacts ON DELETE CASCADE,
  author_id uuid NOT NULL REFERENCES users, parent_id uuid REFERENCES work_versions,
  input_ids uuid[] NOT NULL DEFAULT '{}', run_id uuid UNIQUE REFERENCES research_jobs ON DELETE CASCADE,
  byte_size bigint NOT NULL CHECK(byte_size>=0), sha256 text NOT NULL,
  request_key text, request_hash text, UNIQUE(author_id,request_key),
  created_at timestamptz NOT NULL DEFAULT now(), sealed_at timestamptz
);
CREATE INDEX work_versions_artifact ON work_versions(artifact_id,sealed_at DESC);
CREATE INDEX work_versions_unfinished ON work_versions(created_at) WHERE sealed_at IS NULL;
ALTER TABLE work_artifacts ADD FOREIGN KEY(head_id) REFERENCES work_versions DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE work_chunks (
  version_id uuid REFERENCES work_versions ON DELETE CASCADE, ordinal integer NOT NULL,
  sha256 text NOT NULL, content bytea NOT NULL, PRIMARY KEY(version_id,ordinal)
);
CREATE TABLE executor_runs (
  job_id uuid PRIMARY KEY REFERENCES research_jobs ON DELETE CASCADE,
  external_id text, dispatched_at timestamptz, last_checked_at timestamptz,
  execution_ms bigint, publication_ms bigint, tool_calls integer,
  output_bytes bigint, cancel_sent_at timestamptz
);
