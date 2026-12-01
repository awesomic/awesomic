DROP TRIGGER IF EXISTS trg_task_planner_decisions_record_spend ON task_planner_decisions;
DROP TRIGGER IF EXISTS trg_task_planner_decisions_stamp_rounds ON task_planner_decisions;
DROP FUNCTION IF EXISTS task_planner_decisions_stamp_rounds();
DROP FUNCTION IF EXISTS task_planner_decisions_record_spend();
DROP TRIGGER IF EXISTS trg_personal_memory_refresh_runs_record_spend ON personal_memory_refresh_runs;
DROP FUNCTION IF EXISTS personal_memory_refresh_runs_record_spend();
DROP TABLE IF EXISTS studio_provider_spend;
DROP TABLE IF EXISTS provider_credit_alert_settings;
