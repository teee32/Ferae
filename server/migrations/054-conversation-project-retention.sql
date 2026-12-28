-- V1 rows (and any writes from an older worker during a rolling upgrade)
-- lack the list of sources sent to the model. Keep that distinction, but
-- preserve a known project when the FK action clears it. No table backfill.
ALTER TABLE research_conversations
  DROP CONSTRAINT conversation_input_scope,
  ADD CONSTRAINT conversation_input_scope CHECK (
    (context_project_id IS NULL OR project_id IS NULL OR context_project_id = project_id) AND
    (context_document_ids IS NULL OR
     (cardinality(context_document_ids) > 0 AND array_ndims(context_document_ids) = 1 AND
      array_position(context_document_ids, NULL) IS NULL))
  ) NOT VALID;

CREATE FUNCTION retain_conversation_project() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.context_project_id := OLD.project_id;
  RETURN NEW;
END;
$$;

CREATE TRIGGER retain_conversation_project
  BEFORE UPDATE OF project_id ON research_conversations
  FOR EACH ROW
  WHEN (OLD.project_id IS NOT NULL AND NEW.project_id IS NULL AND OLD.context_project_id IS NULL)
  EXECUTE FUNCTION retain_conversation_project();
