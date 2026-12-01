ALTER TABLE rag_template_calls
  ADD CONSTRAINT rag_template_calls_run_id_fkey
  FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE;
