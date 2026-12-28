-- A handoff is shared deliberately, unlike prompts, drafts and job ledgers.
CREATE TABLE project_handoffs (
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  version integer NOT NULL CHECK (version > 0),
  author_id uuid REFERENCES users ON DELETE SET NULL,
  decisions text NOT NULL,
  todos text NOT NULL,
  selected jsonb NOT NULL CHECK (jsonb_typeof(selected)='array'),
  suggestions jsonb NOT NULL CHECK (jsonb_typeof(suggestions)='array'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(project_id,version)
);
