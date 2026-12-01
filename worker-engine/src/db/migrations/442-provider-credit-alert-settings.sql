
CREATE TABLE IF NOT EXISTS provider_credit_alert_settings (
  provider TEXT PRIMARY KEY CHECK (provider IN ('claude', 'codex')),
  monthly_budget_usd NUMERIC(12, 4) NOT NULL CHECK (monthly_budget_usd > 0),
  remaining_budget_usd NUMERIC(12, 4) NULL CHECK (remaining_budget_usd IS NULL OR remaining_budget_usd >= 0),
  remaining_budget_recorded_at TIMESTAMPTZ NULL,
  runway_days INTEGER NOT NULL DEFAULT 3 CHECK (runway_days > 0 AND runway_days <= 31),
  updated_by UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((remaining_budget_usd IS NULL) = (remaining_budget_recorded_at IS NULL))
);

CREATE TABLE IF NOT EXISTS studio_provider_spend (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex')),
  source TEXT NOT NULL CHECK (source IN (
    'brief_planner', 'memory_refresh', 'safety_screen',
    'chat_title', 'chat_recap', 'compaction', 'video_review', 'design_md'
  )),
  cost_usd NUMERIC(12, 6) NOT NULL CHECK (cost_usd > 0),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS studio_provider_spend_occurred_idx ON studio_provider_spend (occurred_at);

CREATE OR REPLACE FUNCTION task_planner_decisions_record_spend() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  already INTEGER := 0;
BEGIN
  IF jsonb_typeof(NEW.rounds) IS DISTINCT FROM 'array' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND jsonb_typeof(OLD.rounds) = 'array' THEN
    already := jsonb_array_length(OLD.rounds);
  END IF;
  INSERT INTO studio_provider_spend (provider, source, cost_usd)
  SELECT paid.provider, 'brief_planner', paid.cost_usd
    FROM (
      SELECT CASE
               WHEN lower(model) LIKE 'claude-%' THEN 'claude'
               WHEN lower(model) LIKE 'gpt-%' OR lower(model) LIKE 'codex-%'
                 OR lower(model) SIMILAR TO 'o[0-9](-%)?' THEN 'codex'
             END AS provider,
             (call.r->>'cost_usd')::numeric AS cost_usd
        FROM jsonb_array_elements(NEW.rounds) WITH ORDINALITY AS call(r, n)
        CROSS JOIN LATERAL (SELECT COALESCE(call.r->>'model', NEW.model) AS model) m
       WHERE call.n > already
         AND jsonb_typeof(call.r) = 'object'
         AND jsonb_typeof(call.r->'cost_usd') = 'number'
    ) paid
   WHERE paid.provider IS NOT NULL
     AND paid.cost_usd > 0;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION task_planner_decisions_stamp_rounds() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  already INTEGER := 0;
BEGIN
  IF jsonb_typeof(NEW.rounds) IS DISTINCT FROM 'array' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND jsonb_typeof(OLD.rounds) = 'array' THEN
    already := jsonb_array_length(OLD.rounds);
  END IF;
  NEW.rounds := COALESCE(
    (SELECT jsonb_agg(
              CASE
                WHEN call.n > already AND jsonb_typeof(call.r) = 'object' AND NOT call.r ? 'recorded_at'
                  THEN call.r || jsonb_build_object('recorded_at', now())
                ELSE call.r
              END
              ORDER BY call.n)
       FROM jsonb_array_elements(NEW.rounds) WITH ORDINALITY AS call(r, n)),
    '[]'::jsonb
  );
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_task_planner_decisions_stamp_rounds ON task_planner_decisions;
CREATE TRIGGER trg_task_planner_decisions_stamp_rounds
  BEFORE INSERT OR UPDATE OF rounds ON task_planner_decisions
  FOR EACH ROW EXECUTE FUNCTION task_planner_decisions_stamp_rounds();

DROP TRIGGER IF EXISTS trg_task_planner_decisions_record_spend ON task_planner_decisions;
CREATE TRIGGER trg_task_planner_decisions_record_spend
  AFTER INSERT OR UPDATE OF rounds ON task_planner_decisions
  FOR EACH ROW EXECUTE FUNCTION task_planner_decisions_record_spend();

CREATE OR REPLACE FUNCTION personal_memory_refresh_runs_record_spend() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  added NUMERIC := COALESCE(NEW.consumed_cost_usd, 0);
  lane TEXT;
  model TEXT := lower(COALESCE(NEW.effective_model, NEW.requested_model));
BEGIN
  IF TG_OP = 'UPDATE' THEN
    added := added - COALESCE(OLD.consumed_cost_usd, 0);
  END IF;
  IF added <= 0 THEN
    RETURN NEW;
  END IF;
  lane := CASE
            WHEN model LIKE 'claude-%' THEN 'claude'
            WHEN model LIKE 'gpt-%' OR model LIKE 'codex-%' OR model SIMILAR TO 'o[0-9](-%)?' THEN 'codex'
          END;
  IF lane IS NOT NULL THEN
    INSERT INTO studio_provider_spend (provider, source, cost_usd) VALUES (lane, 'memory_refresh', added);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_personal_memory_refresh_runs_record_spend ON personal_memory_refresh_runs;
CREATE TRIGGER trg_personal_memory_refresh_runs_record_spend
  AFTER INSERT OR UPDATE OF consumed_cost_usd ON personal_memory_refresh_runs
  FOR EACH ROW EXECUTE FUNCTION personal_memory_refresh_runs_record_spend();


INSERT INTO studio_provider_spend (provider, source, cost_usd, occurred_at)
SELECT paid.provider, 'brief_planner', paid.cost_usd, paid.occurred_at
  FROM (
    SELECT CASE
             WHEN lower(COALESCE(call.r->>'model', d.model)) LIKE 'claude-%' THEN 'claude'
             WHEN lower(COALESCE(call.r->>'model', d.model)) LIKE 'gpt-%'
               OR lower(COALESCE(call.r->>'model', d.model)) LIKE 'codex-%'
               OR lower(COALESCE(call.r->>'model', d.model)) SIMILAR TO 'o[0-9](-%)?' THEN 'codex'
           END AS provider,
           (call.r->>'cost_usd')::numeric AS cost_usd,
           (call.r->>'recorded_at')::timestamptz AS occurred_at
      FROM task_planner_decisions d
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(d.rounds) = 'array' THEN d.rounds ELSE '[]'::jsonb END
      ) AS call(r)
     WHERE jsonb_typeof(call.r) = 'object'
       AND jsonb_typeof(call.r->'recorded_at') = 'string'
       AND jsonb_typeof(call.r->'cost_usd') = 'number'
  ) paid
 WHERE paid.provider IS NOT NULL
   AND paid.cost_usd > 0
   AND NOT EXISTS (SELECT 1 FROM studio_provider_spend WHERE source = 'brief_planner');

INSERT INTO studio_provider_spend (provider, source, cost_usd, occurred_at)
SELECT paid.provider, 'memory_refresh', paid.cost_usd, paid.occurred_at
  FROM (
    SELECT CASE
             WHEN lower(COALESCE(effective_model, requested_model)) LIKE 'claude-%' THEN 'claude'
             WHEN lower(COALESCE(effective_model, requested_model)) LIKE 'gpt-%'
               OR lower(COALESCE(effective_model, requested_model)) LIKE 'codex-%'
               OR lower(COALESCE(effective_model, requested_model)) SIMILAR TO 'o[0-9](-%)?' THEN 'codex'
           END AS provider,
           consumed_cost_usd AS cost_usd,
           COALESCE(finished_at, created_at) AS occurred_at
      FROM personal_memory_refresh_runs
     WHERE consumed_cost_usd > 0
  ) paid
 WHERE paid.provider IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM studio_provider_spend WHERE source = 'memory_refresh');
