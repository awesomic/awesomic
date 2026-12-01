
BEGIN;

DELETE FROM steps s
USING (
  SELECT
    run_id,
    phase,
    (ARRAY_AGG(id ORDER BY
      CASE status
        WHEN 'completed' THEN 0
        WHEN 'running'   THEN 1
        WHEN 'failed'    THEN 2
        WHEN 'pending'   THEN 3
        ELSE 4
      END,
      started_at NULLS LAST,
      id
    ))[1] AS keep_id
  FROM steps
  GROUP BY run_id, phase
  HAVING COUNT(*) > 1
) dups
WHERE s.run_id = dups.run_id
  AND s.phase  = dups.phase
  AND s.id   <> dups.keep_id;

ALTER TABLE steps
  ADD CONSTRAINT steps_run_phase_unique UNIQUE (run_id, phase);

COMMIT;
