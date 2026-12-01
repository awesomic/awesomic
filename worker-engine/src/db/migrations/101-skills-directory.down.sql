
ALTER TABLE IF EXISTS skills DROP CONSTRAINT IF EXISTS skills_latest_version_fkey;

DROP TABLE IF EXISTS skill_sync_runs;
DROP TABLE IF EXISTS skill_stats;
DROP TABLE IF EXISTS skill_usage_events;
DROP TABLE IF EXISTS skill_likes;
DROP TABLE IF EXISTS skill_bindings;
DROP TABLE IF EXISTS skill_versions;
DROP TABLE IF EXISTS skills;
