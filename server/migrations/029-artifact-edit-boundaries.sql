CREATE TABLE artifact_edit_boundaries (
  id uuid PRIMARY KEY,
  artifact_id uuid NOT NULL REFERENCES work_artifacts(id) ON DELETE CASCADE,
  version_id uuid NOT NULL REFERENCES work_versions(id) ON DELETE CASCADE,
  run_id uuid REFERENCES research_jobs(id) ON DELETE CASCADE,
  kind text NOT NULL,
  object_id text NOT NULL
);
CREATE INDEX artifact_edits_by_artifact ON artifact_edit_boundaries(artifact_id);
