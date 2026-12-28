-- Additive opt-in. No user, history, grant or embedding is read on upgrade.
CREATE TABLE memory_settings (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspaces,
  version integer NOT NULL CHECK (version > 0),
  enabled boolean NOT NULL DEFAULT false,
  auto_capture boolean NOT NULL DEFAULT false,
  background boolean NOT NULL DEFAULT false,
  learn_from_tasks boolean NOT NULL DEFAULT false,
  across_projects boolean NOT NULL DEFAULT false,
  include_shared boolean NOT NULL DEFAULT false,
  token_budget integer NOT NULL DEFAULT 512 CHECK (token_budget BETWEEN 64 AND 2048),
  provider_revision_ids uuid[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (workspace_id,user_id)
);

-- Persona identity is independent of a run, a name and a template revision.
CREATE TABLE memory_agents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  name text NOT NULL,
  role text NOT NULL,
  template_key text,
  template_version text,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deleted_at timestamptz,
  UNIQUE (workspace_id,user_id,id)
);
CREATE INDEX memory_agent_list ON memory_agents(user_id,created_at DESC,id) WHERE deleted_at IS NULL;

-- Scope never widens on project deletion. Keep the original project identifier
-- and check the live project on every read. Deletion by owner remains possible
-- without granting access to even the name of a withdrawn project.
CREATE TABLE memory_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspaces,
  project_id uuid,
  agent_id uuid,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  category text NOT NULL CHECK (category IN ('preference','profile','goal','decision','hypothesis','method','lesson','observation')),
  origin text NOT NULL CHECK (origin IN ('manual','explicit','inferred','import','agent','source','outcome')),
  status text NOT NULL CHECK (status IN ('pending','confirmed','superseded','rejected','forgotten')),
  policy text NOT NULL CHECK (policy IN ('auto','selected','local')),
  content text NOT NULL CHECK (length(content)<=2000),
  content_hash text NOT NULL,
  normalized_text text NOT NULL,
  search_vector tsvector NOT NULL,
  slot text,
  source jsonb NOT NULL CHECK (jsonb_typeof(source)='object'),
  importance integer NOT NULL CHECK (importance BETWEEN 1 AND 5),
  confidence smallint NOT NULL CHECK (confidence BETWEEN 0 AND 100),
  occurrences integer NOT NULL DEFAULT 1,
  replaces uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz,
  deleted_at timestamptz,
  FOREIGN KEY (workspace_id,user_id,agent_id) REFERENCES memory_agents(workspace_id,user_id,id),
  CHECK ((deleted_at IS NULL) = (status NOT IN ('forgotten','rejected'))),
  CHECK (deleted_at IS NULL OR (content='' AND normalized_text='' AND content_hash='' AND slot IS NULL AND source='{}')),
  UNIQUE (id,user_id)
);
CREATE UNIQUE INDEX memory_exact ON memory_items(user_id,project_id,agent_id,content_hash) NULLS NOT DISTINCT
  WHERE status IN ('pending','confirmed');
CREATE UNIQUE INDEX memory_choice ON memory_items(user_id,project_id,agent_id,slot) NULLS NOT DISTINCT
  WHERE slot IS NOT NULL AND status='confirmed';
CREATE INDEX memory_owner_list ON memory_items(user_id,updated_at DESC,id) WHERE deleted_at IS NULL;
CREATE INDEX memory_scope ON memory_items(user_id,project_id,agent_id,category,importance DESC,updated_at DESC)
  WHERE status='confirmed';
CREATE INDEX memory_source_check ON memory_items(user_id,project_id,agent_id)
  WHERE deleted_at IS NULL AND source->>'kind' NOT IN ('manual','import','agent');
CREATE INDEX memory_due ON memory_items(user_id,expires_at) WHERE expires_at IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX memory_fts ON memory_items USING gin(search_vector) WHERE deleted_at IS NULL;
CREATE INDEX memory_substring ON memory_items USING gin(normalized_text gin_trgm_ops) WHERE deleted_at IS NULL;

-- Revision history is owner-only. Scope and provenance are immutable. Reject
-- and forget erase every historical body as well as the current index.
CREATE TABLE memory_versions (
  item_id uuid NOT NULL REFERENCES memory_items ON DELETE CASCADE,
  version integer NOT NULL,
  content text NOT NULL,
  category text NOT NULL,
  slot text,
  policy text NOT NULL,
  status text NOT NULL,
  importance integer NOT NULL,
  expires_at timestamptz,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (item_id,version)
);

-- An explicit, revocable projection of one version. Never copy the private
-- body to the knowledge base, project history, a job or a share record.
CREATE TABLE memory_shares (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id uuid NOT NULL UNIQUE REFERENCES memory_items ON DELETE CASCADE,
  version integer NOT NULL,
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  provider_revision_ids uuid[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX memory_shared_project ON memory_shares(project_id,created_at DESC);

CREATE TABLE memory_embeddings (
  item_id uuid NOT NULL REFERENCES memory_items ON DELETE CASCADE,
  version integer NOT NULL,
  space_id uuid NOT NULL REFERENCES embedding_spaces ON DELETE CASCADE,
  provider_revision_id uuid NOT NULL REFERENCES provider_revisions,
  embedding vector NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (item_id,space_id)
);

-- Every consumed dependency follows the answer, including both sides of a
-- turn and any summaries. Preserve missing dependencies after hard source
-- deletion: an empty join must never make an old answer visible again.
CREATE TABLE memory_uses (
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  target_kind text NOT NULL CHECK (target_kind IN ('conversation','message','checkpoint','agent_job')),
  target_id uuid NOT NULL,
  item_id uuid NOT NULL,
  version integer NOT NULL,
  share_id uuid,
  agent_id uuid,
  project_id uuid,
  provider_revision_id uuid NOT NULL,
  relation text NOT NULL CHECK (relation IN ('direct','inherited','capture')),
  reason text NOT NULL,
  tokens integer NOT NULL DEFAULT 0,
  position integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id,target_kind,target_id,item_id)
);
CREATE INDEX memory_downstream ON memory_uses(item_id,version,target_kind);
CREATE TABLE memory_frequency (
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  item_id uuid NOT NULL REFERENCES memory_items ON DELETE CASCADE,
  uses bigint NOT NULL DEFAULT 1,
  last_used_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id,item_id)
);
CREATE INDEX memory_frequency_item ON memory_frequency(item_id);
