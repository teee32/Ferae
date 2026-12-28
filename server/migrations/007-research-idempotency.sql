ALTER TABLE research_jobs ADD COLUMN idempotency_key text;
ALTER TABLE research_jobs ADD COLUMN request_fingerprint text;
ALTER TABLE research_jobs ADD CONSTRAINT research_jobs_idempotency UNIQUE(user_id,idempotency_key);
ALTER TABLE research_jobs ADD CONSTRAINT research_jobs_idempotency_pair CHECK ((idempotency_key IS NULL) = (request_fingerprint IS NULL));
