
CREATE TABLE exports (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id          UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  format          TEXT NOT NULL
                  CHECK (format IN ('zip','pdf','pptx_editable','pptx_screens','standalone_html','claude_code_handoff','canva')),
  artifact_hash   TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('queued','rendering','done','failed')),
  size_bytes      BIGINT,
  file_path       TEXT,
  download_url    TEXT,
  expires_at      TIMESTAMPTZ,
  error           TEXT,
  idempotency_key TEXT,
  metadata        JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (run_id, format, artifact_hash)
);

CREATE INDEX idx_exports_run ON exports(run_id);
CREATE INDEX idx_exports_idempotency_key
  ON exports(idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TRIGGER trg_exports_updated_at BEFORE UPDATE ON exports
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
