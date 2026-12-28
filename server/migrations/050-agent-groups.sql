-- The generic workers must be stopped before introducing the private agent queue.
-- Preserve checks extended independently by other job/queue migrations.
DO $$
DECLARE kinds text; queues text;
BEGIN
  SELECT pg_get_expr(conbin,conrelid) INTO STRICT kinds FROM pg_constraint
    WHERE conrelid='research_jobs'::regclass AND conname='research_jobs_kind_check';
  SELECT pg_get_expr(conbin,conrelid) INTO STRICT queues FROM pg_constraint
    WHERE conrelid='research_jobs'::regclass AND conname='research_jobs_queue_check';
  ALTER TABLE research_jobs DROP CONSTRAINT research_jobs_kind_check;
  ALTER TABLE research_jobs DROP CONSTRAINT research_jobs_queue_check;
  EXECUTE format('ALTER TABLE research_jobs ADD CONSTRAINT research_jobs_kind_check CHECK ((%s) OR kind=''agent_task'')',kinds);
  EXECUTE format('ALTER TABLE research_jobs ADD CONSTRAINT research_jobs_queue_check CHECK (
    (kind<>''agent_task'' AND (%s)) OR
    (kind=''agent_task'' AND queue=''agent'' AND project_id IS NOT NULL AND document_id IS NULL))',queues);
END $$;

-- Scheduling and context stay private to the requester. Shared output is sealed by
-- the existing version service under the same project and research_jobs.id.
CREATE TABLE agent_groups (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  goal text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('graph','dynamic')),
  max_concurrency integer NOT NULL CHECK (max_concurrency BETWEEN 1 AND 8),
  budget jsonb NOT NULL,
  agents jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(agents)='array'),
  status text NOT NULL DEFAULT 'running' CHECK (status IN
    ('running','waiting_approval','paused','unknown','cancelled','succeeded','partial','failed')),
  request_key text NOT NULL,
  request_hash text NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  event_cursor bigint NOT NULL DEFAULT 0,
  served_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (user_id,request_key)
);
CREATE INDEX agent_groups_by_owner ON agent_groups(user_id,project_id,created_at DESC,id DESC);
CREATE INDEX agent_groups_schedule ON agent_groups(served_at NULLS FIRST,created_at,id)
  WHERE status IN ('running','unknown','paused');

-- Job status, lease, per-attempt lifecycle and output use research_jobs. The
-- group lock serializes DAG transitions, reservations and cancellations.
CREATE TABLE agent_tasks (
  job_id uuid PRIMARY KEY REFERENCES research_jobs ON DELETE CASCADE,
  group_id uuid NOT NULL REFERENCES agent_groups ON DELETE CASCADE,
  task_key text NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 0 AND 31),
  spec jsonb NOT NULL,
  pin jsonb NOT NULL,
  budget jsonb NOT NULL,
  phase text NOT NULL CHECK (phase IN ('pending','ready','running','waiting_external',
    'waiting_approval','paused','unknown','blocked','cancelled','succeeded','failed')),
  approved_at timestamptz,
  usage jsonb NOT NULL DEFAULT '{}',
  charged jsonb NOT NULL DEFAULT '{}',
  reservation jsonb,
  reserved_at timestamptz,
  submissions integer NOT NULL DEFAULT 0,
  checks integer NOT NULL DEFAULT 0,
  cancel_after timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  UNIQUE (group_id,task_key),
  UNIQUE (group_id,ordinal)
);
CREATE INDEX agent_tasks_cancellation ON agent_tasks(cancel_after) WHERE cancel_after IS NOT NULL;

-- Per-group cursor allocation and insertion share the state transition transaction.
CREATE TABLE agent_events (
  group_id uuid NOT NULL REFERENCES agent_groups ON DELETE CASCADE,
  cursor bigint NOT NULL,
  task_key text,
  kind text NOT NULL,
  stage text,
  request_hash text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (group_id,cursor)
);
CREATE UNIQUE INDEX agent_action_receipts ON agent_events(group_id,request_hash) WHERE request_hash IS NOT NULL;
