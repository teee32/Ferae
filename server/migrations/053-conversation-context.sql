-- Citation lists describe the answer, not every source sent to a provider.
-- NULL identifies historical rows whose uncited inputs cannot be recovered.
-- Keep the original project ID if project_id is SET NULL on project deletion.
ALTER TABLE research_conversations
  ADD COLUMN context_document_ids uuid[],
  ADD COLUMN context_project_id uuid,
  ADD CONSTRAINT conversation_input_scope CHECK (
    (context_document_ids IS NULL AND context_project_id IS NULL) OR
    (context_document_ids IS NOT NULL AND cardinality(context_document_ids) > 0 AND
     array_ndims(context_document_ids) = 1 AND array_position(context_document_ids, NULL) IS NULL)
  ) NOT VALID;
