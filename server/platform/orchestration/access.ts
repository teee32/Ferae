// Shared by paginated reads, event streams and dormant permission checks.
// Their outer aliases are agent_groups g and projects p. Even a task key or
// group title can reveal which document the owner once had access to.
export const readableSources = `NOT EXISTS (
  SELECT 1 FROM agent_tasks t
    CROSS JOIN LATERAL jsonb_to_recordset(t.pin->'sources')
      AS pin(document_id uuid,revision_id uuid,fingerprint text)
  WHERE t.group_id=g.id AND NOT EXISTS (
    SELECT 1 FROM project_documents pd
      JOIN documents d ON d.id=pd.document_id AND d.workspace_id=p.workspace_id
      JOIN document_revisions r ON r.document_id=d.id AND r.id=pin.revision_id
      JOIN document_indexes i ON i.revision_id=r.id AND i.fingerprint=pin.fingerprint
    WHERE pd.project_id=p.id AND pd.document_id=pin.document_id
  )
)`;
