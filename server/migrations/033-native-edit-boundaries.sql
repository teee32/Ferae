-- The host already holds the artifact row lock while publishing a handoff.
ALTER TABLE native_artifacts ADD COLUMN edit_boundaries jsonb NOT NULL DEFAULT '[]'::jsonb;
