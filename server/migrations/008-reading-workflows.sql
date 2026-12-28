ALTER TABLE research_jobs DROP CONSTRAINT research_jobs_kind_check;
ALTER TABLE research_jobs ADD CONSTRAINT research_jobs_kind_check CHECK (kind IN
  ('parse','compile','embed','thought_tree','summary','translation','concepts','vibe','suggestions',
   'dictionary','sentence_analysis','passage_explanation','reading_brief','reading_path'));
ALTER TABLE research_jobs ADD COLUMN queue text NOT NULL DEFAULT 'batch' CHECK (queue IN ('batch','interactive'));
CREATE INDEX research_jobs_queue_claim ON research_jobs(queue,status,available_at,created_at);

ALTER TABLE analysis_artifacts ADD COLUMN visibility text NOT NULL DEFAULT 'document' CHECK (visibility IN ('document','private'));
ALTER TABLE annotations ADD COLUMN analysis_snapshot jsonb;
ALTER TABLE annotations ADD COLUMN request_key text;
ALTER TABLE annotations ADD COLUMN request_fingerprint text;
CREATE UNIQUE INDEX annotations_request ON annotations(user_id,request_key) WHERE request_key IS NOT NULL;
ALTER TABLE project_notes ADD COLUMN attachments jsonb NOT NULL DEFAULT '[]';
ALTER TABLE project_notes ADD COLUMN request_key text;
ALTER TABLE project_notes ADD COLUMN request_fingerprint text;
CREATE UNIQUE INDEX project_notes_request ON project_notes(user_id,request_key) WHERE request_key IS NOT NULL;

CREATE TABLE reading_paths (
  id uuid PRIMARY KEY,
  job_id uuid NOT NULL UNIQUE REFERENCES research_jobs(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  document_id uuid REFERENCES documents(id) ON DELETE CASCADE,
  question text NOT NULL,
  sources jsonb NOT NULL,
  steps jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX reading_paths_user ON reading_paths(user_id,created_at DESC);
