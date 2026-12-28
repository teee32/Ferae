-- Completing maintenance used to UPDATE each indexed body. PostgreSQL
-- cannot make that a HOT update because the cursor was an index predicate.
-- Keep one pending generation per item and consume only the narrow entry.
-- Carry unfinished work across the change. No old conversations are read.
CREATE TABLE memory_changes (
  item_id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  version integer NOT NULL CHECK (version>0),
  updated_at timestamptz NOT NULL,
  FOREIGN KEY (item_id,user_id) REFERENCES memory_items(id,user_id) ON DELETE CASCADE
);

-- Both the constraint check and removal are by primary/unique key. Keep
-- a plan prepared before the first ANALYZE from scanning the body table
-- once per insert. Never change the connection's other query plans.
CREATE FUNCTION queue_memory_change() RETURNS trigger LANGUAGE plpgsql SET enable_seqscan=off AS $$
BEGIN
  IF NEW.status IN ('pending','confirmed') THEN
    INSERT INTO memory_changes(item_id,user_id,version,updated_at)
      VALUES(NEW.id,NEW.user_id,NEW.version,NEW.updated_at)
      ON CONFLICT (item_id) DO UPDATE
      SET user_id=EXCLUDED.user_id,version=EXCLUDED.version,updated_at=EXCLUDED.updated_at;
  ELSE
    DELETE FROM memory_changes WHERE item_id=NEW.id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER memory_item_generation AFTER INSERT OR UPDATE OF version,status,updated_at ON memory_items
  FOR EACH ROW EXECUTE FUNCTION queue_memory_change();

-- Creating the trigger takes a table lock excluding concurrent writers,
-- retained by the migration transaction until the replacement is ready.
INSERT INTO memory_changes(item_id,user_id,version,updated_at)
  SELECT id,user_id,version,updated_at FROM memory_items
  WHERE status IN ('confirmed','pending') AND organized_version<>version;
-- Only the derived cursor introduced in 072 moves. An absent entry means
-- that the current version needs no further work.
ALTER TABLE memory_items DROP COLUMN organized_version;
CREATE INDEX memory_unorganized ON memory_changes(user_id,updated_at,item_id);
ANALYZE memory_changes;
