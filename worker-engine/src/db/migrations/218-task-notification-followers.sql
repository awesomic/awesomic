CREATE TABLE task_notification_followers (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  following BOOLEAN NOT NULL DEFAULT TRUE,
  source TEXT NOT NULL DEFAULT 'participation',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, task_id),
  CONSTRAINT task_notification_followers_source_check
    CHECK (source IN ('participation', 'explicit')),
  CONSTRAINT task_notification_followers_participation_enabled_check
    CHECK (source <> 'participation' OR following = TRUE)
);

CREATE INDEX idx_task_notification_followers_following
  ON task_notification_followers(task_id, user_id)
  WHERE following = TRUE;

DROP INDEX push_deliveries_decision_unique;
CREATE UNIQUE INDEX push_deliveries_decision_unique
  ON push_deliveries(user_id, task_id, transition_key)
  WHERE endpoint_hash IS NULL;

INSERT INTO task_notification_followers (user_id, task_id, following, source)
SELECT DISTINCT participant.user_id, participant.task_id, TRUE, 'participation'
  FROM (
    SELECT u.id AS user_id, s.task_id
      FROM agent_messages m
      JOIN agent_sessions s ON s.id = m.session_id
      JOIN users u ON u.id::text = m.content->'author'->>'id'
     WHERE m.role = 'user' AND m.message_type = 'message'
    UNION
    SELECT c.author_id AS user_id, c.task_id
      FROM agent_task_comments c
     WHERE c.author_id IS NOT NULL AND c.deleted_at IS NULL
  ) participant
ON CONFLICT (user_id, task_id) DO NOTHING;

CREATE FUNCTION task_notification_follow_agent_message()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.role = 'user' AND NEW.message_type = 'message' THEN
    INSERT INTO task_notification_followers (user_id, task_id, following, source)
    SELECT u.id, s.task_id, TRUE, 'participation'
      FROM agent_sessions s
      JOIN users u ON u.id::text = NEW.content->'author'->>'id'
     WHERE s.id = NEW.session_id
    ON CONFLICT (user_id, task_id) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_agent_messages_task_notification_follow
AFTER INSERT ON agent_messages
FOR EACH ROW EXECUTE FUNCTION task_notification_follow_agent_message();

CREATE FUNCTION task_notification_follow_comment()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.author_id IS NOT NULL AND NEW.deleted_at IS NULL THEN
    INSERT INTO task_notification_followers (user_id, task_id, following, source)
    VALUES (NEW.author_id, NEW.task_id, TRUE, 'participation')
    ON CONFLICT (user_id, task_id) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_agent_task_comments_task_notification_follow
AFTER INSERT ON agent_task_comments
FOR EACH ROW EXECUTE FUNCTION task_notification_follow_comment();
