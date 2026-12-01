CREATE TYPE personal_memory_source_kind AS ENUM ('manual_import', 'manual_edit', 'agent_explicit', 'agent_transfer', 'daily_refresh');
ALTER TABLE personal_memory
  ADD COLUMN source_kind personal_memory_source_kind NOT NULL DEFAULT 'manual_import',
  ADD COLUMN source_message_id UUID REFERENCES agent_messages(id) ON DELETE SET NULL,
  ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
CREATE TABLE personal_memory_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), memory_id UUID NOT NULL REFERENCES personal_memory(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL, category TEXT NOT NULL, content TEXT NOT NULL, source_kind personal_memory_source_kind NOT NULL,
  source_message_id UUID REFERENCES agent_messages(id) ON DELETE SET NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(memory_id, revision)
);

CREATE TABLE personal_memory_state (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  revision BIGINT NOT NULL DEFAULT 0,
  source_cursor TEXT, activation_cursor TEXT, last_refreshed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO personal_memory_state (user_id, revision)
  SELECT user_id, 0 FROM personal_memory GROUP BY user_id
  ON CONFLICT (user_id) DO NOTHING;
INSERT INTO personal_memory_versions (memory_id, revision, category, content, source_kind, source_message_id)
  SELECT id, revision, category, content, source_kind, source_message_id FROM personal_memory;
