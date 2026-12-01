CREATE OR REPLACE FUNCTION map_task_stage(p_status TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_status
    WHEN 'draft' THEN 'todo'           WHEN 'running' THEN 'in_progress'
    WHEN 'review' THEN 'needs_review'  WHEN 'waiting_review' THEN 'needs_review'
    WHEN 'waiting_selection' THEN 'needs_review' WHEN 'awaiting_direction' THEN 'needs_review'
    WHEN 'failed' THEN 'blocked'       WHEN 'on_hold' THEN 'on_hold'
    WHEN 'completed' THEN 'done'       ELSE 'todo' END $$;

CREATE TABLE IF NOT EXISTS work_items (
  id            UUID PRIMARY KEY,                 -- backfilled rows reuse tasks.id (same id as the chat)
  team_id       UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  project_id    UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title         TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 300),
  description   TEXT NULL CHECK (description IS NULL OR char_length(description) <= 20000),
  done_criteria JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(done_criteria) = 'array' AND jsonb_array_length(done_criteria) <= 10),
  stage         TEXT NOT NULL DEFAULT 'todo' CHECK (stage IN ('todo','in_progress','needs_review','blocked','on_hold','done')),
  assignee_kind TEXT NULL CHECK (assignee_kind IN ('person','agent','talent','match')),
  assignee_user_id UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  agent_provider TEXT NULL CHECK (agent_provider IN ('claude','codex','opencode','cursor')),
  version       INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by    UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  created_via   TEXT NOT NULL CHECK (created_via IN ('board','quick_add','message','voice','call_item','inbox','slash','track',
                  'suggestion','teammate_assign','marketplace','agent','backfill')),
  migrated_at   TIMESTAMPTZ NULL,
  completed_at  TIMESTAMPTZ NULL,
  archived_at   TIMESTAMPTZ NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT work_items_assignee_shape_check CHECK (COALESCE((
       (assignee_kind IS NULL     AND assignee_user_id IS NULL     AND agent_provider IS NULL)
    OR (assignee_kind IN ('person','talent') AND assignee_user_id IS NOT NULL AND agent_provider IS NULL)
    OR (assignee_kind = 'agent'   AND assignee_user_id IS NULL     AND agent_provider IS NOT NULL)
    OR (assignee_kind = 'match'   AND assignee_user_id IS NULL     AND agent_provider IS NULL)), FALSE)),
  CONSTRAINT work_items_done_shape_check CHECK ((stage = 'done') = (completed_at IS NOT NULL))
);
DROP TRIGGER IF EXISTS trg_work_items_updated_at ON work_items;
CREATE TRIGGER trg_work_items_updated_at BEFORE UPDATE ON work_items FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE INDEX IF NOT EXISTS idx_work_items_project_stage ON work_items (project_id, stage, updated_at DESC) WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_work_items_team ON work_items (team_id);
CREATE INDEX IF NOT EXISTS idx_work_items_assignee ON work_items (assignee_user_id, stage) WHERE archived_at IS NULL AND assignee_user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS work_item_chats (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  work_item_id UUID NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  chat_id      UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,   -- any kind: agent, group_chat, dm, thread
  role         TEXT NOT NULL CHECK (role IN ('primary','related')),
  linked_via   TEXT NOT NULL CHECK (linked_via IN ('create','track','suggestion','agent','manual','message','backfill')),
  linked_by    UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  linked_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  unlinked_at  TIMESTAMPTZ NULL,
  unlinked_by  UUID NULL REFERENCES users(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_work_item_chats_primary      ON work_item_chats (work_item_id) WHERE role = 'primary' AND unlinked_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_work_item_chats_link         ON work_item_chats (work_item_id, chat_id) WHERE unlinked_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_work_item_chats_chat_primary ON work_item_chats (chat_id) WHERE role = 'primary' AND unlinked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_work_item_chats_chat ON work_item_chats (chat_id) WHERE unlinked_at IS NULL;

CREATE TABLE IF NOT EXISTS work_item_events (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  work_item_id   UUID NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  actor_user_id  UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  type           TEXT NOT NULL CHECK (type IN ('created','stage_changed','criteria_ticked','criteria_edited','assigned',
                   'due_changed','titled','commented','chat_linked','chat_unlinked','reverted','reopened',
                   'confirm_requested','confirm_resolved','archived','migrated','moved_back')),
  source_chat_id UUID NULL REFERENCES tasks(id) ON DELETE SET NULL,
  before JSONB NULL, after JSONB NULL,
  version_after  INTEGER NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_work_item_events_item ON work_item_events (work_item_id, created_at DESC);

CREATE TABLE IF NOT EXISTS migration_progress (
  name TEXT PRIMARY KEY CHECK (name ~ '^[a-z0-9_]{1,64}$'),
  cursor UUID NULL, rows_done BIGINT NOT NULL DEFAULT 0, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
