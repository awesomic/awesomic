DROP INDEX IF EXISTS cursor_jwt_issuers_active_refresh_idx;
ALTER TABLE personal_memory_refresh_runs DROP COLUMN IF EXISTS provider_admitted_at;
DELETE FROM cursor_jwt_issuers WHERE owner_kind = 'memory_refresh';
ALTER TABLE cursor_jwt_issuers
  DROP CONSTRAINT IF EXISTS cursor_jwt_issuers_exact_owner_check,
  DROP COLUMN IF EXISTS refresh_attempt_id,
  DROP COLUMN IF EXISTS refresh_run_id,
  DROP COLUMN IF EXISTS owner_kind,
  ALTER COLUMN turn_id SET NOT NULL;
