-- Stop all older workers before upgrading. The worker queue is shared by every job kind.
ALTER TABLE research_jobs DROP CONSTRAINT research_jobs_kind_check;
ALTER TABLE research_jobs ADD CONSTRAINT research_jobs_kind_check CHECK (kind IN (
  'parse','compile','embed','thought_tree','summary','translation','concepts','vibe','suggestions',
  'dictionary','sentence_analysis','passage_explanation','reading_brief','reading_path','index_enrichment','research_task'
));

-- A sequence number identifies a logical step. Keep each dispatch reservation even
-- when its worker dies and a later attempt can safely retry that step.
CREATE TABLE task_steps (
  job_id uuid NOT NULL REFERENCES research_jobs(id) ON DELETE CASCADE,
  seq integer NOT NULL CHECK(seq > 0),
  attempt integer NOT NULL,
  kind text NOT NULL CHECK(kind IN ('model','tool','skill')),
  tool text NOT NULL,
  input jsonb NOT NULL,
  input_digest text NOT NULL,
  pins jsonb NOT NULL,
  evidence text NOT NULL CHECK(evidence IN ('none','source','external')),
  idempotent boolean NOT NULL DEFAULT false,
  status text NOT NULL CHECK(status IN ('started','succeeded','refused','failed','timed_out','interrupted')),
  reason_code text,
  reserved jsonb NOT NULL,
  usage jsonb NOT NULL DEFAULT '{}',
  output jsonb,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  PRIMARY KEY(job_id,seq,attempt)
);

CREATE TABLE plugin_packages (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  digest text NOT NULL,
  format text NOT NULL CHECK(format IN ('agent-plugin','claude-plugin','agent-skill')),
  name text NOT NULL,
  model jsonb NOT NULL,
  files jsonb NOT NULL,
  bytes integer NOT NULL,
  uploaded_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(workspace_id,digest)
);
CREATE TABLE plugin_installations (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  package_id uuid NOT NULL REFERENCES plugin_packages(id),
  slug text NOT NULL,
  state text NOT NULL DEFAULT 'staged' CHECK(state IN ('staged','approved','ready','enabled','disabled','removed')),
  permissions jsonb NOT NULL DEFAULT '{}',
  grant_revision integer NOT NULL DEFAULT 0,
  catalog jsonb NOT NULL DEFAULT '[]',
  catalog_digest text,
  prepared_digest text,
  server_status jsonb NOT NULL DEFAULT '{}',
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX plugin_active_slug ON plugin_installations(workspace_id,slug) WHERE state='enabled';
CREATE UNIQUE INDEX plugin_installed_package ON plugin_installations(workspace_id,package_id) WHERE state<>'removed';

CREATE TABLE plugin_secrets (
  id uuid PRIMARY KEY,
  installation_id uuid NOT NULL REFERENCES plugin_installations(id) ON DELETE CASCADE,
  server text NOT NULL,
  vault_id uuid NOT NULL REFERENCES vaults(id),
  ciphertext jsonb NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  UNIQUE(installation_id,server)
);
CREATE TABLE plugin_secret_grants (
  id uuid PRIMARY KEY,
  secret_id uuid NOT NULL REFERENCES plugin_secrets(id) ON DELETE CASCADE,
  mode text NOT NULL CHECK(mode IN ('temporary','full')),
  encrypted_key jsonb,
  expires_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  CHECK((mode='temporary' AND encrypted_key IS NULL AND expires_at IS NOT NULL)
     OR (mode='full' AND encrypted_key IS NOT NULL)),
  UNIQUE(secret_id)
);
