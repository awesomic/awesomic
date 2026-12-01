ALTER TABLE runtime_tokens DROP CONSTRAINT IF EXISTS runtime_tokens_audience_check;
ALTER TABLE runtime_tokens ADD CONSTRAINT runtime_tokens_audience_check CHECK (audience IN ('llm.openai','llm.anthropic','llm.cursor','llm.openrouter','openrouter.image','templates.rag','project.files.mutation','site.management','video.studio','app.runtime','memory','transfer','runner.heartbeat','runner.command','runner.provision','logs.ingest','preview.route'));

CREATE TABLE memory_transfer_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  source_message_id UUID REFERENCES agent_messages(id) ON DELETE SET NULL,
  source_message_key UUID NOT NULL,
  source_digest TEXT NOT NULL CHECK (source_digest ~ '^[a-f0-9]{64}$'),
  source_kind TEXT NOT NULL DEFAULT 'external_import' CHECK (source_kind = 'external_import'),
  external_content TEXT NOT NULL CHECK (octet_length(external_content) BETWEEN 1 AND 200000),
  projects_authorized BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, team_id, source_message_key)
);

CREATE TABLE project_creation_provenance (
  project_id UUID PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  transfer_action_id UUID NOT NULL REFERENCES memory_transfer_actions(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  source_message_id UUID REFERENCES agent_messages(id) ON DELETE SET NULL,
  source_message_key UUID NOT NULL,
  source_key TEXT NOT NULL CHECK (source_key ~ '^[a-z0-9][a-z0-9-]{0,127}$'),
  source_kind TEXT NOT NULL DEFAULT 'agent_transfer' CHECK (source_kind = 'agent_transfer'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (transfer_action_id, source_key)
);

CREATE INDEX project_creation_provenance_transfer_idx
  ON project_creation_provenance(transfer_action_id, created_at, project_id);

CREATE TABLE memory_transfer_saves (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  memory_id UUID NOT NULL REFERENCES personal_memory(id) ON DELETE CASCADE,
  transfer_action_id UUID NOT NULL REFERENCES memory_transfer_actions(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  source_message_id UUID REFERENCES agent_messages(id) ON DELETE SET NULL,
  source_message_key UUID NOT NULL,
  source_key TEXT NOT NULL CHECK (source_key ~ '^[a-f0-9]{32}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (transfer_action_id, source_key),
  UNIQUE (transfer_action_id, memory_id)
);

CREATE INDEX memory_transfer_saves_transfer_idx
  ON memory_transfer_saves(transfer_action_id, created_at, memory_id);

CREATE FUNCTION enforce_memory_transfer_write_bounds() RETURNS TRIGGER AS $$
DECLARE existing_count INTEGER;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM memory_transfer_actions a
     WHERE a.id = NEW.transfer_action_id AND a.user_id = NEW.user_id
       AND a.team_id = NEW.team_id AND a.source_message_id = NEW.source_message_id
       AND a.source_message_key = NEW.source_message_key
     FOR UPDATE
  ) THEN
    RAISE EXCEPTION 'transfer_action_authority_invalid';
  END IF;

  IF TG_TABLE_NAME = 'project_creation_provenance' THEN
    IF EXISTS (
      SELECT 1 FROM project_creation_provenance p
       WHERE p.transfer_action_id = NEW.transfer_action_id AND p.source_key = NEW.source_key
    ) THEN RETURN NEW; END IF;
    SELECT COUNT(*) INTO existing_count FROM project_creation_provenance
      WHERE transfer_action_id = NEW.transfer_action_id;
    IF existing_count >= 10 THEN RAISE EXCEPTION 'transfer_project_limit_exceeded'; END IF;
    IF NOT EXISTS (
      SELECT 1 FROM projects p WHERE p.id = NEW.project_id AND p.created_by = NEW.user_id
        AND p.team_id = NEW.team_id AND p.visibility = 'private'
    ) THEN RAISE EXCEPTION 'transfer_project_authority_invalid'; END IF;
  ELSE
    IF EXISTS (
      SELECT 1 FROM memory_transfer_saves s
       WHERE s.transfer_action_id = NEW.transfer_action_id AND s.source_key = NEW.source_key
    ) THEN RETURN NEW; END IF;
    SELECT COUNT(*) INTO existing_count FROM memory_transfer_saves
      WHERE transfer_action_id = NEW.transfer_action_id;
    IF existing_count >= 20 THEN RAISE EXCEPTION 'transfer_memory_limit_exceeded'; END IF;
    IF NOT EXISTS (
      SELECT 1 FROM personal_memory pm WHERE pm.id = NEW.memory_id AND pm.user_id = NEW.user_id
    ) THEN RAISE EXCEPTION 'transfer_memory_authority_invalid'; END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER project_creation_provenance_bounds
  BEFORE INSERT ON project_creation_provenance
  FOR EACH ROW EXECUTE FUNCTION enforce_memory_transfer_write_bounds();
CREATE TRIGGER memory_transfer_saves_bounds
  BEFORE INSERT ON memory_transfer_saves
  FOR EACH ROW EXECUTE FUNCTION enforce_memory_transfer_write_bounds();
