CREATE TABLE vaults (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL, owner_id uuid NOT NULL REFERENCES users(id),
  name text NOT NULL, scope text NOT NULL CHECK (scope IN ('personal','workspace')), version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE vault_members (
  vault_id uuid NOT NULL REFERENCES vaults(id) ON DELETE CASCADE, user_id uuid NOT NULL REFERENCES users(id),
  role text NOT NULL CHECK (role IN ('manager','decrypt')), PRIMARY KEY(vault_id,user_id)
);
CREATE TABLE vault_envelopes (
  id text PRIMARY KEY, vault_id uuid NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id), kind text NOT NULL CHECK (kind IN ('password','recovery','passkey','member')),
  payload jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE encryption_identities (
  user_id uuid PRIMARY KEY REFERENCES users(id), vault_id uuid NOT NULL REFERENCES vaults(id),
  public_jwk jsonb NOT NULL, encrypted_private jsonb NOT NULL, fingerprint text NOT NULL,
  version integer NOT NULL DEFAULT 1, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE provider_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL, owner_id uuid NOT NULL REFERENCES users(id),
  vault_id uuid NOT NULL REFERENCES vaults(id), name text NOT NULL, scope text NOT NULL CHECK (scope IN ('personal','workspace')),
  current_revision_id uuid, deleted_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE provider_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), provider_id uuid NOT NULL REFERENCES provider_profiles(id),
  protocol text NOT NULL CHECK (protocol IN ('openai','openai-responses','anthropic','ollama')),
  base_url text NOT NULL, model text NOT NULL, purpose text NOT NULL CHECK (purpose IN ('chat','embedding')),
  secret jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE provider_profiles ADD CONSTRAINT provider_current_revision FOREIGN KEY(current_revision_id) REFERENCES provider_revisions(id);
CREATE TABLE execution_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), provider_id uuid NOT NULL REFERENCES provider_profiles(id),
  revision_id uuid NOT NULL REFERENCES provider_revisions(id), created_by uuid NOT NULL REFERENCES users(id),
  mode text NOT NULL CHECK (mode IN ('temporary','full')), expires_at timestamptz, job_id uuid,
  encrypted_key jsonb, revoked_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (revoked_at IS NOT NULL OR (mode='temporary' AND expires_at IS NOT NULL AND encrypted_key IS NULL) OR (mode='full' AND expires_at IS NULL AND job_id IS NULL AND encrypted_key IS NOT NULL))
);
CREATE INDEX execution_grants_lookup ON execution_grants(revision_id) WHERE revoked_at IS NULL;
CREATE TABLE provider_defaults (
  scope_key text PRIMARY KEY, scope text NOT NULL CHECK(scope IN ('personal','workspace','project','personal_project')),
  user_id uuid REFERENCES users(id), workspace_id uuid NOT NULL, project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  purpose text NOT NULL CHECK(purpose IN ('chat','embedding')), provider_id uuid NOT NULL REFERENCES provider_profiles(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE model_usage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id), provider_id uuid NOT NULL REFERENCES provider_profiles(id),
  revision_id uuid NOT NULL REFERENCES provider_revisions(id), grant_id uuid REFERENCES execution_grants(id), model text NOT NULL,
  project_id uuid REFERENCES projects(id) ON DELETE SET NULL, job_id uuid,
  purpose text NOT NULL, input_tokens integer, output_tokens integer, latency_ms integer NOT NULL, status text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX model_usage_user_time ON model_usage(user_id,created_at DESC);
