-- The human-readable public label on an old external token is insufficient
-- to acquire a private host added later. Never serialize these private pins.
ALTER TABLE external_clients ADD COLUMN executor_pins jsonb NOT NULL
  DEFAULT '[]' CHECK (jsonb_typeof(executor_pins) = 'array');
