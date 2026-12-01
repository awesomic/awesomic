SET LOCAL lock_timeout = '5s';   -- fail fast instead of queueing behind long tasks readers/writers

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'agent';
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_kind_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_kind_check
  CHECK (kind IN ('agent','dm','group_chat','thread')) NOT VALID;          -- v2 widens as a strict superset

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS parent_task_id  UUID NULL;
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_parent_task_fk;
ALTER TABLE tasks ADD CONSTRAINT tasks_parent_task_fk
  FOREIGN KEY (parent_task_id) REFERENCES tasks(id) ON DELETE CASCADE NOT VALID;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS root_message_id UUID NULL;      -- FK added after chat_messages
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_thread_shape_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_thread_shape_check CHECK (
  (kind = 'thread') = (parent_task_id IS NOT NULL AND root_message_id IS NOT NULL)) NOT VALID;

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS dm_key TEXT NULL;
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_dm_key_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_dm_key_check CHECK (
  (kind = 'dm') = (dm_key IS NOT NULL)
  AND (dm_key IS NULL OR dm_key ~ '^[0-9a-f-]{36}:[0-9a-f-]{36}$')) NOT VALID;

ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_kind_project_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_kind_project_check CHECK (
  (kind <> 'group_chat' OR project_id IS NOT NULL OR archived_at IS NOT NULL)
  AND (kind <> 'dm' OR project_id IS NULL)) NOT VALID;
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_group_title_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_group_title_check CHECK (
  kind <> 'group_chat' OR (title IS NOT NULL AND char_length(btrim(title)) BETWEEN 1 AND 80)) NOT VALID;

CREATE UNIQUE INDEX IF NOT EXISTS uq_tasks_dm_key ON tasks (dm_key) WHERE dm_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_tasks_thread_per_root ON tasks (parent_task_id, root_message_id) WHERE kind = 'thread';
CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks (parent_task_id, last_activity_at DESC) WHERE parent_task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_root_message ON tasks (root_message_id) WHERE root_message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS task_members (
  task_id    UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       TEXT NOT NULL DEFAULT 'member',
  invited_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,                    -- NULL on the creator's row and DM rows
  joined_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  left_at    TIMESTAMPTZ NULL,
  PRIMARY KEY (task_id, user_id),
  CONSTRAINT task_members_role_check CHECK (role IN ('owner','member'))           -- v2 superset: admin, guest
);
CREATE INDEX IF NOT EXISTS idx_task_members_user_active ON task_members (user_id, task_id) WHERE left_at IS NULL;

CREATE TABLE IF NOT EXISTS chat_messages (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),   -- the client sends it: a retry hits the PK
  task_id                UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  kind                   TEXT NOT NULL DEFAULT 'message',
  author_user_id         UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  author_detached_reason TEXT NULL,
  body                   TEXT NOT NULL DEFAULT '',
  metadata               JSONB NOT NULL DEFAULT '{}'::jsonb,
  mentioned_user_ids     UUID[] NOT NULL DEFAULT '{}',
  edited_at              TIMESTAMPTZ NULL,
  deleted_at             TIMESTAMPTZ NULL,
  created_at             TIMESTAMPTZ(3) NOT NULL DEFAULT NOW(),        -- overwritten by 8a0; same precision as tasks.last_activity_at
  CONSTRAINT chat_messages_kind_check CHECK (kind IN ('message','system')),                 -- v2 superset
  CONSTRAINT chat_messages_detached_reason_check CHECK (
    author_detached_reason IS NULL OR author_detached_reason IN ('account_deleted')),
  CONSTRAINT chat_messages_body_length_check CHECK (char_length(body) <= 50000),
  CONSTRAINT chat_messages_metadata_check CHECK (
    jsonb_typeof(metadata) = 'object' AND pg_column_size(metadata) <= 16385),
  CONSTRAINT chat_messages_mentions_check CHECK (cardinality(mentioned_user_ids) <= 20),
  CONSTRAINT chat_messages_author_check CHECK (
    kind = 'system' OR author_user_id IS NOT NULL OR author_detached_reason IS NOT NULL),
  CONSTRAINT chat_messages_system_event_check CHECK (     -- COALESCE: a missing key must FAIL, not pass as NULL
    kind <> 'system' OR COALESCE(metadata->>'event','') IN ('created','joined','left','tracked'))
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_task_created ON chat_messages (task_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_chat_messages_author ON chat_messages (author_user_id) WHERE author_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_chat_messages_mentions ON chat_messages USING GIN (mentioned_user_ids)
  WHERE cardinality(mentioned_user_ids) > 0;

ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_root_message_fk;
ALTER TABLE tasks ADD CONSTRAINT tasks_root_message_fk
  FOREIGN KEY (root_message_id) REFERENCES chat_messages(id) ON DELETE NO ACTION NOT VALID;

CREATE OR REPLACE FUNCTION chat_messages_before_insert() RETURNS TRIGGER AS $$
DECLARE v_last timestamptz;
BEGIN
  IF NEW.kind = 'message' THEN
    SELECT last_activity_at INTO v_last FROM tasks WHERE id = NEW.task_id FOR NO KEY UPDATE;
    NEW.created_at := GREATEST(date_trunc('milliseconds', clock_timestamp()),
                               COALESCE(v_last, '-infinity') + interval '1 millisecond');
  ELSE
    NEW.created_at := date_trunc('milliseconds', clock_timestamp());   -- system lines never bump, never lock
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_chat_messages_before_insert ON chat_messages;
CREATE TRIGGER trg_chat_messages_before_insert BEFORE INSERT ON chat_messages
  FOR EACH ROW EXECUTE FUNCTION chat_messages_before_insert();

CREATE OR REPLACE FUNCTION chat_messages_after_insert() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.kind = 'message' THEN
    UPDATE tasks SET last_activity_at = NEW.created_at
     WHERE id = NEW.task_id AND last_activity_at < NEW.created_at;
    IF NEW.author_user_id IS NOT NULL AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = NEW.task_id AND t.kind = 'thread') THEN
      INSERT INTO task_notification_followers (user_id, task_id, following, source)
      VALUES (NEW.author_user_id, NEW.task_id, TRUE, 'participation')
      ON CONFLICT (user_id, task_id) DO NOTHING;
    END IF;
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_chat_messages_after_insert ON chat_messages;
CREATE TRIGGER trg_chat_messages_after_insert AFTER INSERT ON chat_messages
  FOR EACH ROW EXECUTE FUNCTION chat_messages_after_insert();

CREATE OR REPLACE FUNCTION task_members_member_line() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.invited_by IS NOT NULL AND NEW.left_at IS NULL THEN
      INSERT INTO chat_messages (task_id, kind, metadata)
      VALUES (NEW.task_id, 'system',
              jsonb_build_object('event','joined','user_id',NEW.user_id,'invited_by',NEW.invited_by));
    END IF;
  ELSIF OLD.left_at IS NULL AND NEW.left_at IS NOT NULL THEN
    INSERT INTO chat_messages (task_id, kind, metadata)
    VALUES (NEW.task_id, 'system', jsonb_build_object('event','left','user_id',NEW.user_id));
  ELSIF OLD.left_at IS NOT NULL AND NEW.left_at IS NULL THEN
    INSERT INTO chat_messages (task_id, kind, metadata)
    VALUES (NEW.task_id, 'system',
            jsonb_strip_nulls(jsonb_build_object('event','joined','user_id',NEW.user_id,'invited_by',NEW.invited_by)));
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_task_members_member_line ON task_members;
CREATE TRIGGER trg_task_members_member_line AFTER INSERT OR UPDATE OF left_at ON task_members
  FOR EACH ROW EXECUTE FUNCTION task_members_member_line();

CREATE OR REPLACE FUNCTION users_detach_chat_messages() RETURNS TRIGGER AS $$
BEGIN
  UPDATE chat_messages SET author_detached_reason = 'account_deleted'
   WHERE author_user_id = OLD.id AND author_detached_reason IS NULL;
  RETURN OLD;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_users_detach_chat_messages ON users;
CREATE TRIGGER trg_users_detach_chat_messages BEFORE DELETE ON users
  FOR EACH ROW EXECUTE FUNCTION users_detach_chat_messages();

CREATE OR REPLACE FUNCTION projects_archive_group_chats() RETURNS TRIGGER AS $$
BEGIN
  UPDATE tasks SET archived_at = COALESCE(archived_at, NOW())
   WHERE project_id = OLD.id AND kind = 'group_chat' AND archived_at IS NULL;
  RETURN OLD;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_projects_archive_group_chats ON projects;
CREATE TRIGGER trg_projects_archive_group_chats BEFORE DELETE ON projects
  FOR EACH ROW EXECUTE FUNCTION projects_archive_group_chats();

CREATE OR REPLACE FUNCTION task_derived_last_activity_at(p_task_id uuid)
RETURNS timestamptz
LANGUAGE sql
STABLE
AS $$
  SELECT date_trunc('milliseconds', GREATEST(
    t.updated_at,
    (SELECT MAX(tm.created_at) FROM task_messages tm WHERE tm.task_id = t.id),
    (SELECT MAX(GREATEST(r.updated_at, r.ended_at, r.started_at)) FROM runs r WHERE r.task_id = t.id),
    (SELECT MAX(GREATEST(
              s.updated_at,
              s.last_message_at,
              (SELECT am.created_at
                 FROM agent_messages am
                WHERE am.session_id = s.id
                ORDER BY am.created_at DESC
                LIMIT 1)
            ))
       FROM agent_sessions s
      WHERE s.task_id = t.id
        AND s.status <> 'archived'),
    (SELECT cm.created_at                        -- 391: newest people message (system lines never count)
       FROM chat_messages cm
      WHERE cm.task_id = t.id AND cm.kind = 'message'
      ORDER BY cm.created_at DESC
      LIMIT 1)                                   -- one probe of idx_chat_messages_task_created
  ))
  FROM tasks t
  WHERE t.id = p_task_id
$$;
