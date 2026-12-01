
ALTER TABLE usage_records
  ADD COLUMN IF NOT EXISTS runtime_server_id UUID REFERENCES runtime_servers(id) ON DELETE SET NULL;
