CREATE TABLE reading_activity (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  revision_id uuid NOT NULL,
  last_read_at timestamptz NOT NULL,
  PRIMARY KEY(user_id,document_id),
  FOREIGN KEY(document_id,revision_id) REFERENCES document_revisions(document_id,id) ON DELETE CASCADE
);
CREATE INDEX reading_activity_recent ON reading_activity(user_id,last_read_at DESC,document_id);
INSERT INTO reading_activity(user_id,document_id,revision_id,last_read_at)
  SELECT user_id,document_id,revision_id,updated_at FROM reading_positions;

CREATE TABLE reading_position_conflicts (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  revision_id uuid NOT NULL,
  base_version integer NOT NULL CHECK(base_version>=0),
  locator jsonb NOT NULL,
  progress double precision NOT NULL CHECK(progress>=0 AND progress<=1),
  fingerprint text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(user_id,document_id,fingerprint),
  FOREIGN KEY(document_id,revision_id) REFERENCES document_revisions(document_id,id) ON DELETE CASCADE
);
CREATE INDEX reading_conflicts_account_document ON reading_position_conflicts(user_id,document_id);

-- Replay records retain the original response and activity time. A late retry
-- cannot restore an older position or refresh recent-reading order.
CREATE TABLE reading_operations (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation_id uuid NOT NULL,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  fingerprint text NOT NULL,
  status_code integer NOT NULL,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id,operation_id)
);
