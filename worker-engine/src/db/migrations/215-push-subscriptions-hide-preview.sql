ALTER TABLE push_subscriptions
  ADD COLUMN IF NOT EXISTS hide_preview BOOLEAN NOT NULL DEFAULT FALSE;

DO $$
DECLARE
  actual_type TEXT;
  actual_not_null BOOLEAN;
  actual_default TEXT;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod),
         a.attnotnull,
         pg_get_expr(d.adbin, d.adrelid)
    INTO actual_type, actual_not_null, actual_default
    FROM pg_attribute a
    LEFT JOIN pg_attrdef d
      ON d.adrelid = a.attrelid
     AND d.adnum = a.attnum
   WHERE a.attrelid = 'push_subscriptions'::regclass
     AND a.attname = 'hide_preview'
     AND a.attnum > 0
     AND NOT a.attisdropped;

  IF NOT FOUND
     OR actual_type IS DISTINCT FROM 'boolean'
     OR actual_not_null IS DISTINCT FROM TRUE
     OR actual_default IS DISTINCT FROM 'false'
  THEN
    RAISE EXCEPTION 'push_subscriptions.hide_preview must be BOOLEAN NOT NULL DEFAULT FALSE';
  END IF;
END;
$$;
