-- Additive, rebuildable indexes. Original blocks, locators and citations are untouched.
ALTER TABLE research_jobs DROP CONSTRAINT research_jobs_kind_check;
ALTER TABLE research_jobs ADD CONSTRAINT research_jobs_kind_check CHECK (kind IN (
  'parse','compile','embed','thought_tree','summary','translation','concepts','vibe','suggestions',
  'dictionary','sentence_analysis','passage_explanation','reading_brief','reading_path','index_enrichment'
));
CREATE UNIQUE INDEX research_jobs_active_enrichment
  ON research_jobs(revision_id,(payload->>'target'))
  WHERE kind='index_enrichment' AND status IN ('queued','running','waiting_authorization');

CREATE TABLE document_enrichments (
  revision_id uuid NOT NULL REFERENCES document_revisions(id) ON DELETE CASCADE,
  target text NOT NULL CHECK (target IN ('structure','lexical')),
  source_fingerprint text NOT NULL,
  index_version text NOT NULL,
  nodes jsonb NOT NULL DEFAULT '[]',
  block_count integer NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(revision_id,target)
);
CREATE TABLE source_lexical_indexes (
  block_id uuid PRIMARY KEY REFERENCES source_blocks(id) ON DELETE CASCADE,
  content_hash text NOT NULL,
  index_version text NOT NULL,
  terms tsvector NOT NULL
);
CREATE INDEX source_lexical_terms ON source_lexical_indexes USING gin(terms);
