-- Out-of-order upgrade from the workflow-only branch. Only the first
-- constraint in 022 needs a different migration path. Keep the installed
-- set (including workflow) and add the backend's external run kind.
DO $$
DECLARE existing text;
BEGIN
  SELECT pg_get_expr(conbin,conrelid) INTO STRICT existing FROM pg_constraint
    WHERE conrelid='research_jobs'::regclass AND conname='research_jobs_kind_check';
  ALTER TABLE research_jobs DROP CONSTRAINT research_jobs_kind_check;
  EXECUTE format('ALTER TABLE research_jobs ADD CONSTRAINT research_jobs_kind_check CHECK ((%s) OR kind=''external_run'')', existing);
END $$;
