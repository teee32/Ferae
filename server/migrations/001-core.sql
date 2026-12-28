CREATE TABLE workspaces (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE users (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  name text NOT NULL,
  role text NOT NULL CHECK(role IN ('owner','admin','member','viewer')),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX users_workspace ON users(workspace_id);
CREATE TABLE passkeys (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL DEFAULT 'Passkey',
  public_key bytea NOT NULL,
  counter bigint NOT NULL DEFAULT 0,
  transports jsonb NOT NULL DEFAULT '[]',
  device_type text NOT NULL,
  backed_up boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);
CREATE INDEX passkeys_user ON passkeys(user_id);
CREATE TABLE sessions (
  id uuid PRIMARY KEY,
  token_hash text NOT NULL UNIQUE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_agent text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX sessions_user ON sessions(user_id);
CREATE TABLE invitations (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  token_hash text NOT NULL UNIQUE,
  role text NOT NULL CHECK(role IN ('admin','member','viewer')),
  created_by uuid NOT NULL REFERENCES users(id),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE auth_challenges (
  token_hash text PRIMARY KEY,
  challenge text NOT NULL,
  purpose text NOT NULL CHECK(purpose IN ('register','login','add_passkey','unlock')),
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  session_id uuid REFERENCES sessions(id) ON DELETE CASCADE,
  payload jsonb NOT NULL DEFAULT '{}',
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_challenges_expiry ON auth_challenges(expires_at);
CREATE TABLE projects (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  owner_id uuid NOT NULL REFERENCES users(id),
  parent_id uuid REFERENCES projects(id) ON DELETE RESTRICT,
  title text NOT NULL,
  goal text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived')),
  visibility text NOT NULL DEFAULT 'private' CHECK(visibility IN ('private','workspace')),
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK(parent_id IS DISTINCT FROM id)
);
CREATE INDEX projects_workspace ON projects(workspace_id);
CREATE INDEX projects_parent ON projects(parent_id);
CREATE TABLE project_members (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK(role IN ('editor','viewer')),
  PRIMARY KEY(project_id,user_id)
);
CREATE TABLE documents (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  owner_id uuid NOT NULL REFERENCES users(id),
  title text NOT NULL,
  format text NOT NULL CHECK(format IN ('pdf','epub','markdown','latex')),
  status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived')),
  current_revision_id uuid,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX documents_workspace ON documents(workspace_id);
CREATE INDEX documents_owner ON documents(owner_id);
CREATE TABLE document_revisions (
  id uuid PRIMARY KEY,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  hash text NOT NULL,
  filename text NOT NULL,
  mime text NOT NULL,
  storage_path text NOT NULL,
  byte_size bigint NOT NULL CHECK(byte_size>=0),
  parse_status text NOT NULL DEFAULT 'queued',
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(document_id,id)
);
ALTER TABLE documents ADD CONSTRAINT documents_current_revision FOREIGN KEY(id,current_revision_id) REFERENCES document_revisions(document_id,id) DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX revisions_document ON document_revisions(document_id);
CREATE TABLE project_documents (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(project_id,document_id)
);
CREATE INDEX project_documents_document ON project_documents(document_id);
CREATE TABLE annotations (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  revision_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('highlight','note','bookmark')),
  quote text NOT NULL DEFAULT '',
  note text NOT NULL DEFAULT '',
  color text NOT NULL DEFAULT '#fde68a',
  locator jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(document_id,revision_id) REFERENCES document_revisions(document_id,id) ON DELETE CASCADE
);
CREATE INDEX annotations_user_document ON annotations(user_id,document_id);
CREATE TABLE reading_positions (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  revision_id uuid NOT NULL,
  locator jsonb NOT NULL,
  progress double precision NOT NULL CHECK(progress>=0 AND progress<=1),
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id,document_id),
  FOREIGN KEY(document_id,revision_id) REFERENCES document_revisions(document_id,id) ON DELETE CASCADE
);
CREATE TABLE project_notes (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id),
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX project_notes_project ON project_notes(project_id);
