
DROP TRIGGER IF EXISTS trg_exports_updated_at ON exports;
DROP INDEX IF EXISTS idx_exports_idempotency_key;
DROP INDEX IF EXISTS idx_exports_run;
DROP TABLE IF EXISTS exports;
