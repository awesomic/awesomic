CREATE TABLE mcp_custom_oauth_clients (
  installation_id UUID PRIMARY KEY REFERENCES mcp_installations(id) ON DELETE CASCADE,
  registration_id UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  issuer TEXT NOT NULL,
  authorization_endpoint TEXT NOT NULL,
  token_endpoint TEXT NOT NULL,
  registration_endpoint TEXT,
  revocation_endpoint TEXT,
  resource TEXT NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  registered_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE mcp_user_oauth_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  installation_id UUID NOT NULL REFERENCES mcp_installations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  registration_id UUID NOT NULL REFERENCES mcp_custom_oauth_clients(registration_id) ON DELETE CASCADE,
  access_ciphertext TEXT NOT NULL,
  refresh_ciphertext TEXT,
  access_expires_at TIMESTAMPTZ,
  refresh_claimed_at TIMESTAMPTZ,
  connected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (installation_id, user_id)
);

CREATE INDEX mcp_user_oauth_tokens_registration_idx ON mcp_user_oauth_tokens (registration_id);

CREATE INDEX mcp_user_oauth_tokens_user_idx ON mcp_user_oauth_tokens (user_id);
