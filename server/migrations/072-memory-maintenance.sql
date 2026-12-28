-- Private, bounded maintenance. Like research leases, each claim has a
-- random fencing token. Public research job payloads and outcomes never
-- receive memory IDs, projections, provider input text or user preferences.
CREATE TABLE memory_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspaces,
  settings_version integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('organize','index')),
  automatic boolean NOT NULL DEFAULT false,
  request_key text,
  input_hash text,
  plan jsonb,
  grant_id uuid,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','cancelled','failed')),
  event_cursor bigint NOT NULL DEFAULT 1,
  attempts integer NOT NULL DEFAULT 0,
  lease_owner uuid,
  lease_until timestamptz,
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  dispatched_at timestamptz,
  error_code text,
  progress jsonb NOT NULL DEFAULT '{"processed":0,"candidates":0,"merged":0,"linked":0,"retired":0,"indexed":0}',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((status='running')=(lease_owner IS NOT NULL AND lease_until IS NOT NULL)),
  CHECK (NOT automatic OR (request_key IS NULL AND kind='organize')),
  CHECK ((kind='index')=(plan IS NOT NULL AND grant_id IS NOT NULL)),
  CHECK (kind='index' OR dispatched_at IS NULL),
  UNIQUE(user_id,request_key)
);
CREATE INDEX memory_jobs_list ON memory_jobs(user_id,created_at DESC,id);
CREATE INDEX memory_jobs_claim ON memory_jobs(available_at,created_at) WHERE status='queued';
CREATE INDEX memory_jobs_restart ON memory_jobs(lease_until) WHERE status='running';
CREATE UNIQUE INDEX memory_jobs_organize ON memory_jobs(user_id)
  WHERE kind='organize' AND status IN ('queued','running');
CREATE INDEX memory_jobs_item_cancel ON memory_jobs USING gin(plan jsonb_path_ops)
  WHERE kind='index' AND status IN ('queued','running');

-- Only incremental references. Consumption, new memories, links, counts
-- and the terminal event commit atomically. No polling of old transcripts.
CREATE TABLE memory_activity (
  sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  settings_version integer NOT NULL,
  job_id uuid NOT NULL,
  event_cursor bigint NOT NULL,
  available_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '5 seconds',
  UNIQUE(job_id,event_cursor)
);
CREATE INDEX memory_activity_due ON memory_activity(available_at,user_id);
CREATE INDEX memory_activity_owner ON memory_activity(user_id,sequence);

CREATE TABLE memory_task_sources (
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  job_id uuid NOT NULL,
  event_cursor bigint NOT NULL,
  item_id uuid NOT NULL REFERENCES memory_items ON DELETE CASCADE,
  PRIMARY KEY(user_id,job_id,event_cursor)
);
CREATE INDEX memory_task_item ON memory_task_sources(item_id);

-- Keep the maintenance cursor outside the body, immutable revisions and
-- use counters. A user without background consent schedules no maintenance.
ALTER TABLE memory_items ADD COLUMN organized_version integer NOT NULL DEFAULT 0;
CREATE INDEX memory_unorganized ON memory_items(user_id,updated_at,id)
  WHERE organized_version<>version AND status IN ('confirmed','pending');

CREATE TABLE memory_links (
  item_id uuid NOT NULL REFERENCES memory_items ON DELETE CASCADE,
  version integer NOT NULL,
  other_id uuid NOT NULL REFERENCES memory_items ON DELETE CASCADE,
  other_version integer NOT NULL,
  relation text NOT NULL CHECK(relation IN ('conflict','similar','related')),
  PRIMARY KEY (item_id,other_id),
  CHECK (item_id < other_id)
);
CREATE INDEX memory_links_other ON memory_links(other_id);

-- The source transaction publishes only a terminal reference. A source
-- submitted before opt-in, a child run, a temporary call, a private model
-- reply or a cancelled task cannot become an automatic learning event.
CREATE FUNCTION enqueue_memory_outcome() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.project_id IS NOT NULL AND NEW.parent_workflow_id IS NULL AND NOT NEW.cancel_requested
    AND NEW.progress->>'private_memory' IS DISTINCT FROM 'true' THEN
    INSERT INTO memory_activity(user_id,settings_version,job_id,event_cursor)
      SELECT NEW.user_id,s.version,NEW.id,NEW.event_cursor FROM memory_settings s
      WHERE s.user_id=NEW.user_id AND s.workspace_id=NEW.workspace_id AND s.enabled
        AND s.background AND s.learn_from_tasks AND NEW.created_at>=s.updated_at
        AND (NEW.kind<>'agent_task' OR EXISTS(SELECT FROM agent_tasks t WHERE t.job_id=NEW.id
          AND t.spec#>>'{memory,mode}' IS DISTINCT FROM 'off'))
      -- Serialize this opt-in check with revocation. Otherwise an outcome
      -- can commit behind the cleanup of its old settings version.
      FOR SHARE OF s ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER memory_outcome AFTER UPDATE OF status ON research_jobs FOR EACH ROW
  WHEN (NEW.status IN ('succeeded','failed') AND NEW.status IS DISTINCT FROM OLD.status
    AND NEW.kind IN ('research_task','workflow','agent_task','external_run'))
  EXECUTE FUNCTION enqueue_memory_outcome();

-- An old opt-in must not spring back to life after disabling then enabling.
CREATE FUNCTION cancel_memory_settings_work() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE memory_jobs SET status='cancelled',lease_owner=NULL,lease_until=NULL,error_code='memory_settings_changed',
    updated_at=clock_timestamp(),event_cursor=event_cursor+1
    WHERE user_id=OLD.user_id AND status IN ('running','queued') AND settings_version<>NEW.version;
  DELETE FROM memory_activity WHERE user_id=OLD.user_id AND settings_version<>NEW.version;
  RETURN NULL;
END $$;
CREATE TRIGGER memory_settings_work AFTER UPDATE OF version ON memory_settings FOR EACH ROW
  EXECUTE FUNCTION cancel_memory_settings_work();

CREATE FUNCTION retire_memory_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM memory_links WHERE item_id=OLD.id OR other_id=OLD.id;
  UPDATE memory_jobs SET status='cancelled',lease_owner=NULL,lease_until=NULL,error_code='memory_unavailable',
    updated_at=clock_timestamp(),event_cursor=event_cursor+1
    WHERE user_id=OLD.user_id AND status IN ('running','queued') AND kind='index'
      AND plan @> jsonb_build_object('items',jsonb_build_array(jsonb_build_object('id',OLD.id,'version',OLD.version)));
  RETURN NULL;
END $$;
CREATE TRIGGER memory_version_changed AFTER UPDATE OF version ON memory_items FOR EACH ROW
  WHEN (NEW.version IS DISTINCT FROM OLD.version) EXECUTE FUNCTION retire_memory_version();
