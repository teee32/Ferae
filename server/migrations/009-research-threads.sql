-- Multi-turn research is additive; historical research_conversations remain intact.
CREATE TABLE research_threads (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  project_id uuid NOT NULL REFERENCES projects(id),
  title text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  draft text NOT NULL DEFAULT '',
  draft_version integer NOT NULL DEFAULT 1,
  provider_id uuid REFERENCES provider_profiles(id),
  embedding_provider_id uuid REFERENCES provider_profiles(id),
  document_ids uuid[] NOT NULL DEFAULT '{}',
  retrieval_mode text NOT NULL DEFAULT 'fulltext' CHECK (retrieval_mode IN ('fulltext','hybrid')),
  auto_compact boolean NOT NULL DEFAULT true,
  compact_threshold integer NOT NULL DEFAULT 75 CHECK (compact_threshold BETWEEN 1 AND 99),
  next_sequence integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX research_threads_user_project ON research_threads(user_id,project_id,updated_at DESC);

CREATE TABLE research_messages (
  id uuid PRIMARY KEY,
  thread_id uuid NOT NULL REFERENCES research_threads(id),
  sequence integer NOT NULL,
  role text NOT NULL CHECK (role IN ('user','assistant')),
  kind text NOT NULL DEFAULT 'message' CHECK (kind IN ('message','compaction')),
  status text NOT NULL CHECK (status IN ('running','succeeded','failed','cancelled','interrupted')),
  content text NOT NULL DEFAULT '',
  citations jsonb NOT NULL DEFAULT '[]',
  evidence_dependencies jsonb NOT NULL DEFAULT '[]',
  usage jsonb,
  request_key text,
  request_fingerprint text,
  input jsonb NOT NULL DEFAULT '{}',
  provider_id uuid REFERENCES provider_profiles(id),
  provider_revision_id uuid REFERENCES provider_revisions(id),
  lease_owner uuid,
  lease_until timestamptz,
  error text,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(thread_id,sequence),
  UNIQUE(thread_id,request_key)
);
CREATE UNIQUE INDEX research_messages_active_thread ON research_messages(thread_id) WHERE status='running';

CREATE TABLE thread_context_checkpoints (
  id uuid PRIMARY KEY,
  thread_id uuid NOT NULL REFERENCES research_threads(id),
  message_id uuid NOT NULL REFERENCES research_messages(id),
  through_sequence integer NOT NULL,
  summary text NOT NULL,
  evidence_dependencies jsonb NOT NULL DEFAULT '[]',
  provider_revision_id uuid NOT NULL REFERENCES provider_revisions(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX thread_checkpoints_latest ON thread_context_checkpoints(thread_id,through_sequence DESC);

CREATE TABLE provider_model_capabilities (
  user_id uuid NOT NULL REFERENCES users(id),
  provider_revision_id uuid NOT NULL REFERENCES provider_revisions(id),
  manual jsonb NOT NULL DEFAULT '{}',
  discovered jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id,provider_revision_id)
);
