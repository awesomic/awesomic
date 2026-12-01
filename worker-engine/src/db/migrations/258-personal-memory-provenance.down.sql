DROP TABLE IF EXISTS personal_memory_state;
DROP TABLE IF EXISTS personal_memory_versions;
ALTER TABLE personal_memory DROP COLUMN IF EXISTS source_message_id;
ALTER TABLE personal_memory DROP COLUMN IF EXISTS source_kind;
ALTER TABLE personal_memory DROP COLUMN IF EXISTS revision;
DROP TYPE IF EXISTS personal_memory_source_kind;
