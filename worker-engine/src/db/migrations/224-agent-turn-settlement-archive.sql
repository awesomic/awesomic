CREATE FUNCTION archive_agent_turn_settlements()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE agent_turn_settlements
     SET state = 'archived',
         updated_at = NOW()
   WHERE session_id = NEW.id
     AND state = 'settlement_pending';
  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_agent_sessions_archive_turn_settlements
AFTER UPDATE ON agent_sessions
FOR EACH ROW
WHEN (NEW.status = 'archived' AND OLD.status IS DISTINCT FROM 'archived')
EXECUTE FUNCTION archive_agent_turn_settlements();

UPDATE agent_turn_settlements AS s
   SET state = 'archived',
       updated_at = NOW()
  FROM agent_sessions AS sess
 WHERE sess.id = s.session_id
   AND sess.status = 'archived'
   AND s.state = 'settlement_pending';
