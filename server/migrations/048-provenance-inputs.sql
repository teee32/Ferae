-- Keep ordinary attachments (no dependencies) out of the downstream index.
CREATE INDEX work_versions_inputs ON work_versions USING gin(input_ids)
  WHERE sealed_at IS NOT NULL AND cardinality(input_ids)>0;
