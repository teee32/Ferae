ALTER TABLE documents ADD COLUMN metadata jsonb NOT NULL DEFAULT '{"authors":[],"year":null,"tags":[]}'::jsonb;
ALTER TABLE documents ADD CONSTRAINT documents_metadata_object CHECK(jsonb_typeof(metadata)='object');
