
CREATE TABLE IF NOT EXISTS admin_operations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  initiator_user_id UUID NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CONSTRAINT admin_operations_status_check
    CHECK (status IN ('pending', 'succeeded', 'failed')),
  result JSONB NULL,
  error JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ NULL,
  CONSTRAINT admin_operations_idempotency_key_key UNIQUE (idempotency_key),
  CONSTRAINT admin_operations_finished_check CHECK ((status = 'pending') = (finished_at IS NULL))
);

CREATE INDEX IF NOT EXISTS admin_operations_target_idx
  ON admin_operations (target_type, target_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS admin_operations_created_idx
  ON admin_operations (created_at DESC, id DESC);
