-- Withdrawal invalidates delayed retries without changing the content
-- version used by the author's private answers, vectors and summaries.
ALTER TABLE memory_items ADD COLUMN sharing_version integer NOT NULL DEFAULT 0 CHECK (sharing_version>=0);
