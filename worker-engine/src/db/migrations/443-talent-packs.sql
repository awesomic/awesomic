
CREATE TABLE IF NOT EXISTS talent_pack_chats (
  pack_id TEXT PRIMARY KEY CHECK (char_length(pack_id) BETWEEN 1 AND 64),
  chat_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  buyer_user_id UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN (
    'pending_payment', 'paid', 'matching', 'active', 'on_hold', 'needs_refund', 'refunded'
  )),
  pack JSONB NOT NULL,
  task_hash TEXT NULL,
  human_task_id UUID NULL REFERENCES tasks(id) ON DELETE SET NULL,
  last_event_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS talent_pack_chats_chat_idx ON talent_pack_chats (chat_id, created_at DESC);
CREATE INDEX IF NOT EXISTS talent_pack_chats_human_task_idx
  ON talent_pack_chats (human_task_id) WHERE human_task_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS talent_pack_funnel_events (
  chat_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  event TEXT NOT NULL CHECK (event IN ('bar_shown', 'bar_clicked', 'brief_completed', 'pay_clicked', 'paid')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (chat_id, event)
);

CREATE INDEX IF NOT EXISTS talent_pack_funnel_events_created_idx
  ON talent_pack_funnel_events (created_at, event);
