DROP TRIGGER IF EXISTS trg_sync_chat_message_legacy_pin ON chat_messages;
DROP FUNCTION IF EXISTS sync_chat_message_legacy_pin();
UPDATE chat_messages
SET metadata = CASE
    WHEN pinned_at IS NOT NULL AND deleted_at IS NULL AND kind = 'message'
    THEN metadata || jsonb_build_object('pinned', jsonb_build_object(
      'by', pinned_by::text,
      'at', to_char(pinned_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
    ELSE metadata - 'pinned'
  END
WHERE pinned_at IS NOT NULL OR metadata ? 'pinned';
DROP INDEX IF EXISTS chat_messages_pinned_idx;
ALTER TABLE chat_messages DROP COLUMN IF EXISTS pinned_by, DROP COLUMN IF EXISTS pinned_at;
