CREATE TYPE personal_memory_refresh_status AS ENUM (
  'reserved', 'succeeded', 'empty_result', 'failed', 'conflict', 'conflict_access_revoked', 'budget_blocked'
);

ALTER TABLE personal_memory ADD COLUMN IF NOT EXISTS retired_at TIMESTAMPTZ;
ALTER TABLE personal_memory ADD COLUMN IF NOT EXISTS retire_reason TEXT;
ALTER TABLE personal_memory DROP CONSTRAINT IF EXISTS personal_memory_user_id_category_content_digest_key;
CREATE UNIQUE INDEX personal_memory_active_user_category_digest_key
  ON personal_memory(user_id, category, content_digest)
  WHERE retired_at IS NULL;

CREATE TABLE personal_memory_refresh_settings (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  timezone_initialized_at TIMESTAMPTZ,
  window_start_minute SMALLINT NOT NULL DEFAULT 120 CHECK (window_start_minute BETWEEN 0 AND 1439),
  provider TEXT NOT NULL DEFAULT 'cursor' CHECK (provider = 'cursor'),
  model TEXT NOT NULL DEFAULT 'cursor/gemini-3.7-flash-high' CHECK (model = 'cursor/gemini-3.7-flash-high'),
  monthly_cap_usd NUMERIC(8, 6) NOT NULL DEFAULT 0.20 CHECK (monthly_cap_usd = 0.20),
  per_run_cap_usd NUMERIC(8, 6) NOT NULL DEFAULT 0.01 CHECK (per_run_cap_usd = 0.01),
  consecutive_failures SMALLINT NOT NULL DEFAULT 0 CHECK (consecutive_failures BETWEEN 0 AND 2),
  paused_reason TEXT,
  last_status personal_memory_refresh_status,
  last_started_at TIMESTAMPTZ,
  last_finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE personal_memory_refresh_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id UUID NOT NULL DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  local_date DATE NOT NULL,
  source_start_created_at TIMESTAMPTZ,
  source_start_id UUID REFERENCES agent_messages(id) ON DELETE SET NULL,
  source_end_created_at TIMESTAMPTZ,
  source_end_id UUID REFERENCES agent_messages(id) ON DELETE SET NULL,
  source_count INTEGER NOT NULL DEFAULT 0 CHECK (source_count >= 0),
  source_bytes INTEGER NOT NULL DEFAULT 0 CHECK (source_bytes >= 0),
  request_bytes INTEGER NOT NULL DEFAULT 0 CHECK (request_bytes >= 0),
  admission_tokens INTEGER NOT NULL DEFAULT 0 CHECK (admission_tokens >= 0),
  admission_limit_tokens INTEGER NOT NULL DEFAULT 20000 CHECK (admission_limit_tokens = 20000),
  estimated_provider_tokens INTEGER NOT NULL DEFAULT 0 CHECK (estimated_provider_tokens >= 0),
  base_revision BIGINT NOT NULL DEFAULT 0,
  requested_provider TEXT NOT NULL,
  requested_model TEXT NOT NULL,
  effective_provider TEXT,
  effective_model TEXT,
  reserved_cost_usd NUMERIC(8, 6) NOT NULL DEFAULT 0 CHECK (reserved_cost_usd >= 0),
  consumed_cost_usd NUMERIC(8, 6) CHECK (consumed_cost_usd >= 0),
  released_cost_usd NUMERIC(8, 6) CHECK (released_cost_usd >= 0),
  input_tokens INTEGER CHECK (input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens >= 0),
  status personal_memory_refresh_status NOT NULL,
  error_code TEXT,
  resulting_revision BIGINT,
  lease_expires_at TIMESTAMPTZ,
  provider_invocation_started_at TIMESTAMPTZ,
  recovered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  CHECK ((status = 'reserved') = (consumed_cost_usd IS NULL AND released_cost_usd IS NULL)),
  CHECK ((status = 'reserved') = (lease_expires_at IS NOT NULL)),
  CHECK (released_cost_usd IS NULL OR released_cost_usd <= reserved_cost_usd),
  CHECK (
    consumed_cost_usd IS NULL OR released_cost_usd IS NULL
    OR consumed_cost_usd + released_cost_usd >= reserved_cost_usd
  ),
  UNIQUE (user_id, local_date)
);

CREATE INDEX personal_memory_refresh_runs_monthly_budget_idx
  ON personal_memory_refresh_runs(user_id, created_at, status);
CREATE INDEX personal_memory_refresh_runs_stale_lease_idx
  ON personal_memory_refresh_runs(lease_expires_at, id)
  WHERE status = 'reserved';

INSERT INTO personal_memory_state (user_id, revision, source_cursor, activation_cursor)
SELECT u.id, 0, eligible.cursor, eligible.cursor
  FROM users u
  LEFT JOIN LATERAL (
    SELECT json_build_object('created_at', am.created_at, 'id', am.id)::text AS cursor
      FROM agent_messages am
      JOIN agent_sessions s ON s.id = am.session_id
      JOIN tasks t ON t.id = s.task_id
      JOIN projects p ON p.id = t.project_id
      JOIN memberships m ON m.team_id = p.team_id AND m.user_id = u.id
     WHERE am.role = 'user'
       AND am.message_type = 'message'
       AND am.content->>'type' = 'message'
       AND am.content->>'role' = 'user'
       AND am.content->'author'->>'id' = u.id::text
       AND t.created_by = u.id
       AND NOT (am.content ? 'attachments')
       AND NOT (am.content ? 'files')
       AND NOT (am.content ? 'hidden_provider_context')
       AND COALESCE(am.content->>'source_kind', '') <> 'external_import'
       AND NOT EXISTS (SELECT 1 FROM memory_transfer_actions a WHERE a.source_message_id = am.id)
     ORDER BY am.created_at DESC, am.id DESC
     LIMIT 1
  ) eligible ON TRUE
ON CONFLICT (user_id) DO UPDATE
  SET source_cursor = COALESCE(personal_memory_state.source_cursor, EXCLUDED.source_cursor),
      activation_cursor = COALESCE(personal_memory_state.activation_cursor, EXCLUDED.activation_cursor),
      updated_at = NOW();

INSERT INTO personal_memory_refresh_settings (user_id)
SELECT id FROM users ON CONFLICT (user_id) DO NOTHING;

CREATE FUNCTION create_default_personal_memory_refresh_state() RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO personal_memory_state (user_id, revision) VALUES (NEW.id, 0)
    ON CONFLICT (user_id) DO NOTHING;
  INSERT INTO personal_memory_refresh_settings (user_id) VALUES (NEW.id)
    ON CONFLICT (user_id) DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER users_default_personal_memory_refresh
  AFTER INSERT ON users
  FOR EACH ROW EXECUTE FUNCTION create_default_personal_memory_refresh_state();
