
DO $$
DECLARE
  sources TEXT[];
  literals INTEGER;
BEGIN
  SELECT array_agg(DISTINCT value ORDER BY value)
    INTO sources
    FROM pg_constraint c,
         LATERAL regexp_matches(pg_get_constraintdef(c.oid), '''([a-z_]+)''', 'g') AS found(match),
         LATERAL (SELECT found.match[1] AS value) v
   WHERE c.conname = 'studio_provider_spend_source_check'
     AND c.conrelid = to_regclass('studio_provider_spend');
  IF sources IS NULL OR 'human_task_type' = ANY (sources) THEN
    RETURN;
  END IF;
  SELECT count(DISTINCT found.match[1])
    INTO literals
    FROM pg_constraint c,
         LATERAL regexp_matches(pg_get_constraintdef(c.oid), '''([^'']*)''', 'g') AS found(match)
   WHERE c.conname = 'studio_provider_spend_source_check'
     AND c.conrelid = to_regclass('studio_provider_spend');
  IF literals <> cardinality(sources) THEN
    RAISE EXCEPTION 'studio_provider_spend_source_check holds a value this migration cannot rebuild';
  END IF;
  sources := array_append(sources, 'human_task_type');
  ALTER TABLE studio_provider_spend DROP CONSTRAINT studio_provider_spend_source_check;
  EXECUTE format(
    'ALTER TABLE studio_provider_spend ADD CONSTRAINT studio_provider_spend_source_check CHECK (source = ANY (%L::text[]))',
    sources
  );
END $$;
