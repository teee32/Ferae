-- PostgreSQL's default selectivity for a JSON expression can predict an
-- almost entirely dynamic bank even when every note is private/manual.
CREATE STATISTICS memory_source_kind ON ((source->>'kind')) FROM memory_items;

-- Make an exact cosine pass over an authorized projection possible without
-- joining all bodies and spilling wide vectors to a temporary hash table.
-- Never include shared projections. Dynamic sources still need a current
-- authorized ID list before scoring. No content, source data or grants here.
ALTER TABLE memory_embeddings
  ADD COLUMN user_id uuid,
  ADD COLUMN workspace_id uuid,
  ADD COLUMN project_id uuid,
  ADD COLUMN agent_id uuid,
  ADD COLUMN expires_at timestamptz,
  ADD COLUMN dependent boolean,
  ADD COLUMN importance integer;

-- This is only an index. Ineligible rows are removed, never re-embedded.
DELETE FROM memory_embeddings v WHERE NOT EXISTS (
  SELECT FROM memory_items m WHERE m.id=v.item_id AND m.version=v.version
    AND m.status='confirmed' AND m.policy='auto' AND m.deleted_at IS NULL);
UPDATE memory_embeddings v SET user_id=m.user_id,workspace_id=m.workspace_id,project_id=m.project_id,
  agent_id=m.agent_id,expires_at=m.expires_at,importance=m.importance,
  dependent=m.source->>'kind' NOT IN ('manual','agent','import')
  FROM memory_items m WHERE m.id=v.item_id;
ALTER TABLE memory_embeddings ALTER COLUMN user_id SET NOT NULL, ALTER COLUMN workspace_id SET NOT NULL,
  ALTER COLUMN dependent SET NOT NULL, ALTER COLUMN importance SET NOT NULL;
CREATE INDEX memory_vector_scope ON memory_embeddings(user_id,provider_revision_id,project_id,agent_id,space_id);

-- Always a primary-key lookup, including the initial bulk build before
-- autoanalyze has observed the first items. Limit this setting to the trigger.
CREATE FUNCTION memory_vector_owner() RETURNS trigger LANGUAGE plpgsql SET enable_seqscan=off AS $$
BEGIN
  SELECT m.user_id,m.workspace_id,m.project_id,m.agent_id,m.expires_at,m.importance,
         m.source->>'kind' NOT IN ('manual','agent','import')
    INTO STRICT NEW.user_id,NEW.workspace_id,NEW.project_id,NEW.agent_id,NEW.expires_at,NEW.importance,NEW.dependent
    FROM memory_items m WHERE m.id=NEW.item_id AND m.version=NEW.version AND m.status='confirmed'
      AND m.policy='auto' AND m.deleted_at IS NULL FOR SHARE;
  RETURN NEW;
END $$;
CREATE TRIGGER memory_vector_owner BEFORE INSERT OR UPDATE ON memory_embeddings FOR EACH ROW
  EXECUTE FUNCTION memory_vector_owner();

-- Keep projections current even for an in-transaction maintenance update.
CREATE FUNCTION invalidate_memory_vector() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM memory_embeddings WHERE item_id=OLD.id;
  RETURN NULL;
END $$;
CREATE TRIGGER invalidate_memory_vector AFTER UPDATE OF version,status,policy,user_id,workspace_id,project_id,agent_id,
  expires_at,importance,source,deleted_at ON memory_items FOR EACH ROW EXECUTE FUNCTION invalidate_memory_vector();
ANALYZE memory_items;
ANALYZE memory_embeddings;
