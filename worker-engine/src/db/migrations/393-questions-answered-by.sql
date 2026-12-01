ALTER TABLE pending_agent_questions
  ADD COLUMN IF NOT EXISTS answered_by UUID NULL REFERENCES users(id) ON DELETE SET NULL;
