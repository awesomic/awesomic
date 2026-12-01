DELETE FROM push_deliveries WHERE event = 'mention';
ALTER TABLE push_deliveries DROP CONSTRAINT IF EXISTS push_deliveries_event_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_event_check
  CHECK (event IN ('needs_input', 'failed', 'finished', 'assigned', 'message'));
