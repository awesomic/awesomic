ALTER TABLE talent_pack_chats ADD COLUMN IF NOT EXISTS last_direct_at TIMESTAMPTZ NULL;
UPDATE talent_pack_chats SET last_direct_at = updated_at
 WHERE buyer_user_id IS NULL AND last_direct_at IS NULL AND last_event_at IS NULL;
