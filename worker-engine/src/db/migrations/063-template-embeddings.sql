
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS vector;
EXCEPTION WHEN OTHERS THEN
  RAISE EXCEPTION 'pgvector extension is required for migration 063 — ensure the postgres image is pgvector/pgvector:pg16 and re-run. Underlying error: %', SQLERRM;
END $$;

CREATE TABLE template_embeddings (
  template_id   UUID PRIMARY KEY REFERENCES templates(id) ON DELETE CASCADE,
  embedding     vector(1536) NOT NULL,
  embed_model   TEXT NOT NULL,                                     -- 'openai/text-embedding-3-large'
  embed_dim     INT  NOT NULL,                                     -- 1536; per-row to support model swap (Req 1.7)
  embedded_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX template_embeddings_cos_idx
  ON template_embeddings
  USING hnsw (embedding vector_cosine_ops);

CREATE TABLE rag_template_calls (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id        UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  role          TEXT NOT NULL,                                     -- 'ux_designer' | 'orchestrator' | …
  phase         TEXT NOT NULL,                                     -- 'ui_design' | 'template_match' | …
  query         TEXT NOT NULL,
  status        TEXT NOT NULL,                                     -- 'ok'|'empty'|'embedding_unavailable'|'rate_limited'|'timeout'
  results       JSONB NOT NULL DEFAULT '[]'::jsonb,
  called_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at  TIMESTAMPTZ,
  CHECK (status IN ('ok', 'empty', 'embedding_unavailable', 'rate_limited', 'timeout'))
);

CREATE INDEX rag_template_calls_run_role_idx
  ON rag_template_calls (run_id, role)
  WHERE status IN ('ok', 'empty') AND role <> 'orchestrator';

CREATE INDEX rag_template_calls_run_called_idx
  ON rag_template_calls (run_id, called_at DESC);
