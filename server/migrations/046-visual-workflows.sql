-- Diagrams and linear templates share one immutable, private version history.
-- The diagram carries structure only. Resource bindings and approvals belong to a run.
ALTER TABLE workflow_template_versions ADD COLUMN visual jsonb
  CHECK (visual IS NULL OR (jsonb_typeof(visual) = 'object' AND steps = '[]'::jsonb));

-- Only a server-created research task or executor run can be a child.
ALTER TABLE research_jobs ADD COLUMN parent_workflow_id uuid REFERENCES research_jobs(id) ON DELETE CASCADE
  CHECK (parent_workflow_id IS NULL OR (kind IN ('research_task', 'external_run') AND parent_workflow_id <> id));
CREATE INDEX workflow_children ON research_jobs (parent_workflow_id) WHERE parent_workflow_id IS NOT NULL;

-- Actor and project scope come from the private research job. Retain the
-- digest of what the requester actually saw, including all input pins.
CREATE TABLE workflow_decisions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES research_jobs(id) ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action text NOT NULL CHECK (action IN ('approve','pause','resume')),
  node_id text,
  operation_hash text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((action = 'approve') = (node_id IS NOT NULL AND operation_hash IS NOT NULL))
);
CREATE INDEX workflow_decisions_by_job ON workflow_decisions(job_id, id);

-- Per-user, per-project procedures. A proposal is inert until the user
-- adopts it. A tombstone hides all earlier edits from the working list.
CREATE TABLE workflow_memories (
  id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_job_id uuid REFERENCES research_jobs(id) ON DELETE SET NULL,
  title text NOT NULL,
  method text NOT NULL,
  visual jsonb CHECK (visual IS NULL OR jsonb_typeof(visual) = 'object'),
  state text NOT NULL CHECK (state IN ('proposed','adopted','deleted')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (id, version)
);
CREATE INDEX workflow_memories_by_owner ON workflow_memories(project_id, user_id, id, version DESC);
