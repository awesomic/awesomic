DROP TRIGGER IF EXISTS trg_agent_task_comments_task_notification_follow ON agent_task_comments;
DROP FUNCTION IF EXISTS task_notification_follow_comment();
DROP TRIGGER IF EXISTS trg_agent_messages_task_notification_follow ON agent_messages;
DROP FUNCTION IF EXISTS task_notification_follow_agent_message();
DROP TABLE IF EXISTS task_notification_followers;
DROP INDEX push_deliveries_decision_unique;
CREATE UNIQUE INDEX push_deliveries_decision_unique
  ON push_deliveries(task_id, transition_key)
  WHERE endpoint_hash IS NULL;
