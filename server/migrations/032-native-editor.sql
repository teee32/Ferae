-- Private working sources are separate from indexed document evidence.
CREATE TABLE native_artifacts (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  filename text NOT NULL,
  head integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX native_artifacts_scope ON native_artifacts(owner_id, project_id);

CREATE TABLE native_versions (
  version_id uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
  artifact_id uuid NOT NULL REFERENCES native_artifacts(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version > 0),
  base_version integer,
  sha256 text NOT NULL,
  source bytea NOT NULL,
  channel text NOT NULL CHECK (channel IN ('agent','manual','workspace')),
  conflict boolean NOT NULL DEFAULT false,
  changes text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (artifact_id, version),
  UNIQUE (artifact_id, version, sha256),
  FOREIGN KEY (artifact_id, base_version) REFERENCES native_versions(artifact_id, version)
);
ALTER TABLE native_artifacts ADD FOREIGN KEY (id, head)
  REFERENCES native_versions(artifact_id, version) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE native_handoffs (
  id uuid PRIMARY KEY,
  artifact_id uuid NOT NULL REFERENCES native_artifacts(id) ON DELETE CASCADE,
  base_version integer NOT NULL,
  base_sha256 text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('agent','manual','workspace')),
  environment_id text,
  location text,
  created_at timestamptz NOT NULL DEFAULT now(),
  result_version integer,
  outcome text CHECK (outcome IN ('unchanged','published','conflict')),
  FOREIGN KEY (artifact_id, base_version, base_sha256) REFERENCES native_versions(artifact_id, version, sha256),
  FOREIGN KEY (artifact_id, result_version) REFERENCES native_versions(artifact_id, version)
);
CREATE INDEX native_handoffs_by_source ON native_handoffs(artifact_id, created_at DESC);

-- Edges point to existing immutable inputs. New artifacts cannot introduce cycles.
CREATE TABLE native_inputs (
  artifact_id uuid NOT NULL REFERENCES native_artifacts(id) ON DELETE CASCADE,
  input_id uuid NOT NULL,
  input_version integer NOT NULL,
  PRIMARY KEY (artifact_id, input_id),
  FOREIGN KEY (input_id, input_version) REFERENCES native_versions(artifact_id, version) ON DELETE CASCADE
);
CREATE INDEX native_inputs_reverse ON native_inputs(input_id);
