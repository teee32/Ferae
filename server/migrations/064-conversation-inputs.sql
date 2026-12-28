-- Keep the scope of the whole prompt private. Only actual citations are
-- returned as evidence. Earlier rows can prove only their recorded citations.
ALTER TABLE research_conversations ADD COLUMN input_dependencies jsonb
  CHECK (input_dependencies IS NULL OR jsonb_typeof(input_dependencies) = 'array');
