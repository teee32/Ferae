-- A temporarily inaccessible scope or source must not be retried by every
-- idle cycle. Keep the exact generation for the owner's next manual pass.
-- A real edit makes it a normal pending change again.
ALTER TABLE memory_changes ADD COLUMN deferred_at timestamptz;
DROP INDEX memory_unorganized;
CREATE INDEX memory_unorganized ON memory_changes(user_id,deferred_at NULLS FIRST,updated_at,item_id);

CREATE OR REPLACE FUNCTION queue_memory_change() RETURNS trigger LANGUAGE plpgsql SET enable_seqscan=off AS $$
BEGIN
  IF NEW.status IN ('pending','confirmed') THEN
    INSERT INTO memory_changes(item_id,user_id,version,updated_at)
      VALUES(NEW.id,NEW.user_id,NEW.version,NEW.updated_at)
      ON CONFLICT (item_id) DO UPDATE
      SET user_id=EXCLUDED.user_id,version=EXCLUDED.version,updated_at=EXCLUDED.updated_at,deferred_at=NULL;
  ELSE
    DELETE FROM memory_changes WHERE item_id=NEW.id;
  END IF;
  RETURN NULL;
END $$;
