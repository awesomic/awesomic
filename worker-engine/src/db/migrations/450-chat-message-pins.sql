
ALTER TABLE chat_messages
  ADD COLUMN IF NOT EXISTS pinned_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS pinned_by UUID NULL;

CREATE INDEX IF NOT EXISTS chat_messages_pinned_idx
  ON chat_messages (task_id, pinned_at DESC)
  WHERE pinned_at IS NOT NULL;

UPDATE chat_messages
SET pinned_at = (metadata->'pinned'->>'at')::timestamptz,
    pinned_by = CASE
      WHEN metadata->'pinned'->>'by' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      THEN (metadata->'pinned'->>'by')::uuid
    END
WHERE metadata ? 'pinned'
  AND pinned_at IS NULL
  AND kind = 'message'
  AND deleted_at IS NULL
  AND metadata->'pinned'->>'at' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$';

CREATE OR REPLACE FUNCTION sync_chat_message_legacy_pin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.pinned_at IS NOT DISTINCT FROM OLD.pinned_at
     AND NEW.pinned_by IS NOT DISTINCT FROM OLD.pinned_by
     AND NEW.metadata->'pinned' IS DISTINCT FROM OLD.metadata->'pinned' THEN
    IF NEW.kind = 'message' AND NEW.deleted_at IS NULL
       AND NEW.metadata->'pinned'->>'at' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$' THEN
      NEW.pinned_at := (NEW.metadata->'pinned'->>'at')::timestamptz;
      NEW.pinned_by := CASE
        WHEN NEW.metadata->'pinned'->>'by' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
        THEN (NEW.metadata->'pinned'->>'by')::uuid
      END;
    ELSE
      NEW.pinned_at := NULL;
      NEW.pinned_by := NULL;
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_sync_chat_message_legacy_pin ON chat_messages;
CREATE TRIGGER trg_sync_chat_message_legacy_pin BEFORE UPDATE OF metadata ON chat_messages
FOR EACH ROW EXECUTE FUNCTION sync_chat_message_legacy_pin();
