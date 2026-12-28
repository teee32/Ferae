-- Multiple approved sources can yield the same content-addressed package.
-- Keep the transport digest separate from the normalized package digest.
-- Never store an operator's local path, private URL or access credentials here.
CREATE TABLE plugin_package_sources (
  package_id uuid NOT NULL REFERENCES plugin_packages(id) ON DELETE CASCADE,
  source_id text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('upload','local','github','https')),
  archive_sha256 text NOT NULL CHECK (archive_sha256 ~ '^[0-9a-f]{64}$'),
  git_sha text CHECK (git_sha IS NULL OR git_sha ~ '^[0-9a-f]{40}$'),
  version text NOT NULL,
  entry text NOT NULL DEFAULT '',
  ecosystem text NOT NULL,
  converted boolean NOT NULL,
  diagnostics jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(diagnostics)='array'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (package_id,source_id,archive_sha256,entry)
);
