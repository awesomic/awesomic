CREATE TABLE IF NOT EXISTS runtime_servers (
  id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id                     UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  project_id                  UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  provider                    TEXT NOT NULL DEFAULT 'digitalocean',
  name                        TEXT,
  status                      TEXT NOT NULL DEFAULT 'quoted'
                              CHECK (status IN (
                                'quoted', 'checkout_pending', 'paid_awaiting_provision',
                                'provisioning', 'bootstrapping', 'active', 'rebooting',
                                'paused', 'payment_past_due', 'suspended', 'abuse_suspended',
                                'provision_failed', 'deleting', 'deleted'
                              )),
  health_status               TEXT NOT NULL DEFAULT 'unknown'
                              CHECK (health_status IN ('unknown', 'healthy', 'degraded', 'unreachable')),
  region                      TEXT NOT NULL,
  provider_size_slug          TEXT NOT NULL,
  provider_image_slug         TEXT,
  external_droplet_id         TEXT,
  provider_action_id          TEXT,
  firewall_id                 TEXT,
  vpc_uuid                    TEXT,
  public_ipv4                 TEXT,
  private_ipv4                TEXT,
  runner_url                  TEXT,
  runner_version              TEXT,
  bootstrap_version           TEXT,
  ssh_key_fingerprint         TEXT,
  provider_project_id         TEXT,
  provider_tags               JSONB NOT NULL DEFAULT '[]'::jsonb,
  provider_metadata           JSONB NOT NULL DEFAULT '{}'::jsonb,
  provider_price_cents        INTEGER NOT NULL CHECK (provider_price_cents >= 0),
  markup_percent              INTEGER NOT NULL DEFAULT 0 CHECK (markup_percent >= 0),
  awesomic_price_cents        INTEGER NOT NULL CHECK (awesomic_price_cents >= 0),
  currency                    TEXT NOT NULL DEFAULT 'usd',
  stripe_checkout_session_id  TEXT,
  stripe_subscription_id      TEXT,
  stripe_price_id             TEXT,
  purchased_by                UUID REFERENCES users(id) ON DELETE SET NULL,
  checkout_idempotency_key    TEXT,
  provision_lease_expires_at  TIMESTAMPTZ,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_servers_checkout_idem
  ON runtime_servers(team_id, project_id, checkout_idempotency_key)
  WHERE status IN ('quoted', 'checkout_pending') AND checkout_idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_servers_stripe_sub
  ON runtime_servers(stripe_subscription_id)
  WHERE stripe_subscription_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_runtime_servers_team
  ON runtime_servers(team_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_runtime_servers_project
  ON runtime_servers(project_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_runtime_servers_droplet
  ON runtime_servers(external_droplet_id)
  WHERE external_droplet_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_runtime_servers_provisioning
  ON runtime_servers(status, provision_lease_expires_at)
  WHERE status IN ('provisioning', 'bootstrapping');

DROP TRIGGER IF EXISTS trg_runtime_servers_updated_at ON runtime_servers;

CREATE TRIGGER trg_runtime_servers_updated_at BEFORE UPDATE ON runtime_servers
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE IF NOT EXISTS runtime_server_project_attachments (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  runtime_server_id      UUID NOT NULL REFERENCES runtime_servers(id) ON DELETE CASCADE,
  project_id             UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  status                 TEXT NOT NULL DEFAULT 'active'
                         CHECK (status IN ('active', 'detached')),
  workspace_path         TEXT,
  public_port            INTEGER,
  start_command          TEXT,
  leased_by              TEXT,
  heartbeat_at           TIMESTAMPTZ,
  sync_cursor            TEXT,
  dev_server_process_id  TEXT,
  preview_url            TEXT,
  last_healthcheck_at    TIMESTAMPTZ,
  last_log_cursor        TEXT,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_attachment_active_server
  ON runtime_server_project_attachments(runtime_server_id)
  WHERE status = 'active';

CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_attachment_active_project
  ON runtime_server_project_attachments(project_id)
  WHERE status = 'active';

DROP TRIGGER IF EXISTS trg_runtime_attachment_updated_at ON runtime_server_project_attachments;

CREATE TRIGGER trg_runtime_attachment_updated_at BEFORE UPDATE ON runtime_server_project_attachments
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
