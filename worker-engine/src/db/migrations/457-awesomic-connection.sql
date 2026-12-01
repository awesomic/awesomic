CREATE TABLE IF NOT EXISTS awesomic_connection (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  instance_id UUID NOT NULL DEFAULT gen_random_uuid(),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'connected', 'disconnected')),
  team_id UUID,
  oauth_client_id TEXT,
  refresh_token_enc TEXT,
  connected_by UUID REFERENCES users(id) ON DELETE SET NULL,
  connected_at TIMESTAMPTZ,
  last_heartbeat_at TIMESTAMPTZ,
  last_content_sync_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT awesomic_connection_connected_complete CHECK (
    status <> 'connected' OR (team_id IS NOT NULL AND oauth_client_id IS NOT NULL AND refresh_token_enc IS NOT NULL)
  )
);
