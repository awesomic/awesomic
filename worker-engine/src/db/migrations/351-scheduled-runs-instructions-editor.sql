ALTER TABLE scheduled_runs
  ADD COLUMN IF NOT EXISTS instructions_edited_by UUID REFERENCES users(id) ON DELETE SET NULL;

UPDATE scheduled_runs SET instructions_edited_by = created_by
 WHERE instructions_edited_by IS NULL AND created_by IS NOT NULL;
