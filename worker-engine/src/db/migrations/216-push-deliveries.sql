CREATE TABLE push_deliveries (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id          UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  event            TEXT NOT NULL,
  transition_key   TEXT NOT NULL,
  endpoint_hash    TEXT,
  outcome          TEXT NOT NULL,
  status_code      INTEGER,
  error_category   TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT push_deliveries_event_check
    CHECK (event IN ('needs_input', 'failed', 'finished')),
  CONSTRAINT push_deliveries_transition_key_check
    CHECK (octet_length(transition_key) BETWEEN 1 AND 128),
  CONSTRAINT push_deliveries_endpoint_hash_check
    CHECK (endpoint_hash IS NULL OR endpoint_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT push_deliveries_outcome_check
    CHECK (outcome IN (
      'attempting', 'sent', 'suppressed_read', 'suppressed_prefs',
      'suppressed_rate', 'failed', 'expired'
    )),
  CONSTRAINT push_deliveries_cardinality_check CHECK (
    (endpoint_hash IS NULL AND outcome IN ('suppressed_read', 'suppressed_prefs', 'suppressed_rate')) OR
    (endpoint_hash IS NOT NULL AND outcome IN ('attempting', 'sent', 'failed', 'expired'))
  ),
  CONSTRAINT push_deliveries_status_check
    CHECK (status_code IS NULL OR status_code BETWEEN 100 AND 599),
  CONSTRAINT push_deliveries_error_category_check
    CHECK (error_category IS NULL OR (
      octet_length(error_category) BETWEEN 1 AND 64 AND
      error_category ~ '^[a-z0-9_]+$'
    )),
  CONSTRAINT push_deliveries_outcome_metadata_check CHECK ((
    (outcome = 'attempting' AND status_code IS NULL AND error_category IS NULL) OR
    (outcome = 'sent' AND status_code IS NOT NULL AND status_code BETWEEN 200 AND 299 AND error_category IS NULL) OR
    (outcome IN ('suppressed_read', 'suppressed_prefs', 'suppressed_rate') AND status_code IS NULL AND error_category IS NULL) OR
    (outcome = 'expired' AND status_code IS NOT NULL AND error_category IS NOT NULL AND status_code IN (404, 410) AND error_category = 'http_' || status_code::text) OR
    (outcome = 'failed' AND (
      (status_code IS NULL AND error_category IS NOT NULL AND error_category IN ('timeout', 'network_error', 'subscription_changed')) OR
      (status_code IS NOT NULL AND
       error_category IS NOT NULL AND
       (status_code < 200 OR status_code > 299) AND
       status_code NOT IN (404, 410) AND
       error_category = 'http_' || status_code::text)
    ))
  ) IS TRUE)
);

CREATE UNIQUE INDEX push_deliveries_decision_unique
  ON push_deliveries(task_id, transition_key)
  WHERE endpoint_hash IS NULL;

CREATE UNIQUE INDEX push_deliveries_endpoint_unique
  ON push_deliveries(task_id, transition_key, endpoint_hash)
  WHERE endpoint_hash IS NOT NULL;

CREATE INDEX idx_push_deliveries_user_rate
  ON push_deliveries(user_id, created_at DESC)
  WHERE outcome IN ('attempting', 'sent');

CREATE INDEX idx_push_deliveries_task_transition
  ON push_deliveries(task_id, transition_key, created_at DESC);
