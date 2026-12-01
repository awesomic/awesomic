CREATE TABLE connect_oauth_clients (
  client_id TEXT PRIMARY KEY CHECK (client_id ~ '^dcr_[0-9a-f-]{36}$'),
  client_name TEXT NOT NULL CHECK (length(client_name) BETWEEN 1 AND 80),
  redirect_uris JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(redirect_uris) = 'array'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ
);

CREATE TABLE connect_grants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('oauth', 'personal_key')),
  client_id TEXT REFERENCES connect_oauth_clients(client_id) ON DELETE CASCADE,
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
  scopes TEXT[] NOT NULL CHECK (scopes = ARRAY['read']::TEXT[] OR scopes = ARRAY['read', 'chat']::TEXT[]),
  resource TEXT NOT NULL CHECK (resource <> ''),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);
CREATE INDEX connect_grants_user_id_idx ON connect_grants(user_id);
CREATE INDEX connect_grants_client_id_idx ON connect_grants(client_id) WHERE client_id IS NOT NULL;

CREATE TABLE connect_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  grant_id UUID NOT NULL REFERENCES connect_grants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh', 'key')),
  token_hash TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  last4 TEXT NOT NULL CHECK (last4 ~ '^[A-Za-z0-9_-]{4}$'),
  expires_at TIMESTAMPTZ,
  consumed_at TIMESTAMPTZ,
  successor_id UUID REFERENCES connect_tokens(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX connect_tokens_grant_id_idx ON connect_tokens(grant_id);
CREATE INDEX connect_tokens_successor_id_idx ON connect_tokens(successor_id) WHERE successor_id IS NOT NULL;
