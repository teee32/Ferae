-- Target references are scoped to an account on the execution service.
CREATE TABLE research_environments (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target text NOT NULL,
  directory text NOT NULL DEFAULT '',
  mode text NOT NULL CHECK(mode IN ('workspace','container','vm')),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX research_environments_owner ON research_environments(project_id,owner_id);
CREATE TABLE environment_tasks (
  id uuid PRIMARY KEY,
  environment_id uuid NOT NULL REFERENCES research_environments(id) ON DELETE CASCADE,
  spec jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX environment_tasks_recent ON environment_tasks(environment_id,created_at DESC);
CREATE TABLE published_artifacts (
  task_id uuid NOT NULL REFERENCES environment_tasks(id) ON DELETE CASCADE,
  name text NOT NULL,
  sha256 text NOT NULL,
  content bytea NOT NULL CHECK(octet_length(content)<=8388608),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(task_id,name)
);
