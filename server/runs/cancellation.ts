// Shared by deletion, cancellation claims and the Linux adapter. Callers use
// j for research_jobs and x for executor_runs and verify the dispatch receipt.
// 068 also schedules older authorizations which predate cancel_requested.
export const externalCancelRequested = `(j.status='cancelled' OR
  (j.status='failed' AND (
    j.cancel_requested OR
    (j.error_code IN ('access_changed','approval_required','approval_changed','knowledge_changed')
      AND x.cancel_due_at IS NOT NULL) OR
    j.progress->>'stage'='dispatch_refused' OR
    (j.error_code IN ('access_changed','plugin_not_enabled') AND EXISTS (
      SELECT 1 FROM plugin_frontend_runs f WHERE f.job_id=j.id
    )) OR
    (j.error_code IN ('access_changed','tool_unavailable') AND EXISTS (
      SELECT 1 FROM local_execution_reservations l WHERE l.job_id=j.id
    ))
  )))`;
