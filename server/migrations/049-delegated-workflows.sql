-- An empty list is never a wildcard. A client cannot automatically acquire
-- access to a later template revision or to another user's private workflow.
ALTER TABLE external_clients ADD COLUMN workflows jsonb NOT NULL DEFAULT '[]'
  CHECK (jsonb_typeof(workflows)='array' AND jsonb_array_length(workflows)<=16);
