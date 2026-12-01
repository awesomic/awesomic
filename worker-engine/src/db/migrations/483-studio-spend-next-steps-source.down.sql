DELETE FROM studio_provider_spend WHERE source = 'next_steps';

DO $$
DECLARE
  def TEXT;
  sources TEXT[];
BEGIN
  SELECT pg_get_constraintdef(c.oid)
    INTO def
    FROM pg_constraint c
   WHERE c.conname = 'studio_provider_spend_source_check'
     AND c.conrelid = to_regclass('studio_provider_spend');
  IF def IS NULL THEN
    RETURN;
  END IF;
  IF def ~ '''\{[a-z_,]+\}''' THEN
    sources := string_to_array(substring(def FROM '''\{([a-z_,]+)\}'''), ',');
  ELSE
    SELECT array_agg(DISTINCT found.match[1] ORDER BY found.match[1])
      INTO sources
      FROM regexp_matches(def, '''([a-z_]+)''', 'g') AS found(match);
  END IF;
  sources := array_remove(sources, 'next_steps');
  IF sources IS NULL OR cardinality(sources) = 0 THEN
    RETURN;
  END IF;
  ALTER TABLE studio_provider_spend DROP CONSTRAINT studio_provider_spend_source_check;
  EXECUTE format(
    'ALTER TABLE studio_provider_spend ADD CONSTRAINT studio_provider_spend_source_check CHECK (source IN (%s))',
    (SELECT string_agg(quote_literal(s), ', ' ORDER BY s) FROM unnest(sources) AS s)
  );
END $$;
