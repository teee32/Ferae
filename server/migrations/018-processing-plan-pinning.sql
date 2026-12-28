-- Preserve pre-switch queued work without rewriting timestamps or processing data.
-- New application enqueues explicitly provide their current plan; older writers
-- and pre-upgrade NULL rows retain the known legacy algorithms.
ALTER TABLE research_jobs ALTER COLUMN processing_plan SET DEFAULT '{"protocol":1,"engine":"vibe-processing-1","legacy":"vibe-native-1","processors":{"text":"legacy","structure":"legacy","file":"legacy","epub":"legacy","pdf_text":"legacy"}}'::jsonb;
UPDATE research_jobs SET processing_plan='{"protocol":1,"engine":"vibe-processing-1","legacy":"vibe-native-1","processors":{"text":"legacy","structure":"legacy","file":"legacy","epub":"legacy","pdf_text":"legacy"}}'::jsonb WHERE processing_plan IS NULL;
ALTER TABLE upload_sessions ALTER COLUMN processing_plan SET DEFAULT '{"protocol":1,"engine":"vibe-processing-1","legacy":"vibe-native-1","processors":{"text":"legacy","structure":"legacy","file":"legacy","epub":"legacy","pdf_text":"legacy"}}'::jsonb;
UPDATE upload_sessions SET processing_plan='{"protocol":1,"engine":"vibe-processing-1","legacy":"vibe-native-1","processors":{"text":"legacy","structure":"legacy","file":"legacy","epub":"legacy","pdf_text":"legacy"}}'::jsonb WHERE processing_plan IS NULL;
