
ALTER TABLE marketplace_human_briefs
  ADD COLUMN briefing_messages_admitted INTEGER NOT NULL DEFAULT 0
    CONSTRAINT marketplace_human_briefs_briefing_messages_admitted_check
    CHECK (briefing_messages_admitted >= 0);

ALTER TABLE usage_records
  ADD COLUMN studio_absorbed BOOLEAN NOT NULL DEFAULT FALSE;

CREATE OR REPLACE FUNCTION usage_records_mark_studio_absorbed() RETURNS TRIGGER AS $$
BEGIN
  NEW.studio_absorbed := NEW.session_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM agent_sessions s WHERE s.id = NEW.session_id AND s.purpose = 'human_briefing'
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_usage_records_mark_studio_absorbed ON usage_records;
CREATE TRIGGER trg_usage_records_mark_studio_absorbed
  BEFORE INSERT ON usage_records
  FOR EACH ROW EXECUTE FUNCTION usage_records_mark_studio_absorbed();
