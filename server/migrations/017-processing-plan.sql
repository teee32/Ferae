-- Plans are fixed when durable work is first claimed. New configuration applies
-- to newly claimed work; interrupted/retried work keeps its original engines.
ALTER TABLE research_jobs ADD COLUMN processing_plan jsonb;
ALTER TABLE upload_sessions ADD COLUMN processing_plan jsonb;
ALTER TABLE upload_sessions ADD COLUMN processing_attempts integer NOT NULL DEFAULT 0 CHECK (processing_attempts >= 0);
