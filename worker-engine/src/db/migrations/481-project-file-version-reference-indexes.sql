SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  wanted RECORD;
  existing RECORD;
BEGIN
  FOR wanted IN
    SELECT *
      FROM (VALUES
        ('idx_project_files_current_version_id', 'project_files', 'current_version_id'),
        ('idx_agent_file_usage_file_version_id', 'agent_file_usage', 'file_version_id')
      ) AS v(index_name, table_name, column_name)
  LOOP
    SELECT i.indisvalid AND i.indisready AS usable,
           i.indrelid = to_regclass(wanted.table_name)
             AND i.indnatts = 1
             AND i.indpred IS NULL
             AND i.indexprs IS NULL
             AND COALESCE(a.attname = wanted.column_name, false) AS matches
      INTO existing
      FROM pg_index i
      LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
     WHERE i.indexrelid = to_regclass(wanted.index_name);

    IF NOT FOUND THEN
      EXECUTE format('CREATE INDEX %I ON %I (%I)', wanted.index_name, wanted.table_name, wanted.column_name);
    ELSIF NOT existing.usable OR NOT existing.matches THEN
      RAISE EXCEPTION 'index % exists but is not a valid index on %(%): drop it and rerun',
        wanted.index_name, wanted.table_name, wanted.column_name;
    END IF;
  END LOOP;
END $$;
