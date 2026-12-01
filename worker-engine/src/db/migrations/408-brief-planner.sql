

CREATE TABLE IF NOT EXISTS task_brief_plans (
  task_id          UUID PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  team_id          UUID NULL REFERENCES teams(id) ON DELETE CASCADE,
  prompt           TEXT NOT NULL,
  model_id         TEXT NULL,
  deliverable      TEXT NULL,
  status           TEXT NOT NULL
                     CHECK (status IN ('planning', 'ready', 'building', 'built')),
  rounds           JSONB NOT NULL DEFAULT '[]'::jsonb,
  summary          TEXT NULL,
  brand            JSONB NULL,
  outcome          TEXT NULL CHECK (outcome IN ('build', 'skip')),
  build_message_id UUID NULL,
  planner_error    TEXT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS task_brief_plans_user_idx ON task_brief_plans (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS brief_planner_settings (
  id            BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  enabled       BOOLEAN NOT NULL DEFAULT false,
  enabled_since TIMESTAMPTZ NULL,
  updated_by    UUID NULL REFERENCES users(id) ON DELETE CASCADE,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO brief_planner_settings (id, enabled) VALUES (true, false) ON CONFLICT (id) DO NOTHING;
