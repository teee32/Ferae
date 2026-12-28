-- The first accepted PDF source identity belongs to the durable job, including
-- attempts that failed before publishing their first staged page. It survives
-- staging cleanup and never modifies previously published evidence.
ALTER TABLE research_jobs ADD COLUMN pdf_processing_source jsonb
  CHECK(pdf_processing_source IS NULL OR jsonb_typeof(pdf_processing_source)='object');
