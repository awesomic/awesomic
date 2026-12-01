CREATE TABLE vercel_app_domains (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hostname TEXT NOT NULL UNIQUE,
  team_id UUID NOT NULL,
  project_id UUID NOT NULL,
  task_id UUID NOT NULL,
  sandbox_name TEXT NOT NULL CHECK (sandbox_name <> ''),
  provider_session_id TEXT NOT NULL CHECK (provider_session_id <> ''),
  receipt_cmd_id TEXT NOT NULL CHECK (receipt_cmd_id <> ''),
  port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
  state TEXT NOT NULL CHECK (state IN ('active', 'retired')),
  activated_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL,
  last_admitted_at TIMESTAMPTZ,
  retired_at TIMESTAMPTZ,
  retired_reason TEXT,
  CHECK (hostname = lower(hostname)),
  CHECK (hostname ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:[.][a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$'),
  CHECK (expires_at > activated_at),
  CHECK (retired_reason IS NULL OR retired_reason IN (
    'replaced', 'stopped', 'expired', 'receipt_missing', 'session_changed',
    'port_changed', 'task_archived', 'task_deleted', 'project_archived',
    'project_deleted', 'quarantined', 'owner_invalid'
  )),
  CHECK ((state = 'active' AND retired_at IS NULL AND retired_reason IS NULL)
      OR (state = 'retired' AND retired_at IS NOT NULL AND retired_reason IS NOT NULL))
);
CREATE UNIQUE INDEX vercel_app_domains_active_task_uq ON vercel_app_domains(task_id) WHERE state = 'active';
CREATE INDEX vercel_app_domains_active_project_idx ON vercel_app_domains(project_id) WHERE state = 'active';

CREATE FUNCTION enforce_vercel_app_domain_owner_264() RETURNS trigger AS $$
BEGIN
  PERFORM 1
    FROM tasks t
    JOIN projects p ON p.id=t.project_id
   WHERE t.id=NEW.task_id
     AND t.project_id=NEW.project_id
     AND t.team_id=NEW.team_id
     AND p.team_id=NEW.team_id
     AND t.archived_at IS NULL
     AND p.status='active'
   FOR SHARE OF t, p;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'vercel app domain task/project ownership is invalid';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER vercel_app_domains_owner_264
BEFORE INSERT ON vercel_app_domains
FOR EACH ROW EXECUTE FUNCTION enforce_vercel_app_domain_owner_264();

CREATE FUNCTION enforce_vercel_app_domain_tombstone_264() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'vercel app domain tombstones cannot be deleted';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
      OR NEW.hostname IS DISTINCT FROM OLD.hostname
      OR NEW.team_id IS DISTINCT FROM OLD.team_id
      OR NEW.project_id IS DISTINCT FROM OLD.project_id
      OR NEW.task_id IS DISTINCT FROM OLD.task_id
      OR NEW.sandbox_name IS DISTINCT FROM OLD.sandbox_name
      OR NEW.provider_session_id IS DISTINCT FROM OLD.provider_session_id
      OR NEW.receipt_cmd_id IS DISTINCT FROM OLD.receipt_cmd_id
      OR NEW.port IS DISTINCT FROM OLD.port
      OR NEW.activated_at IS DISTINCT FROM OLD.activated_at
      OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION 'vercel app domain identity is immutable';
  END IF;
  IF OLD.state = 'retired' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'vercel app domain tombstones are immutable';
  END IF;
  IF OLD.state = 'active' AND NEW.state = 'active'
      AND (NEW.retired_at IS DISTINCT FROM OLD.retired_at
        OR NEW.retired_reason IS DISTINCT FROM OLD.retired_reason) THEN
    RAISE EXCEPTION 'active vercel app domain cannot carry retirement metadata';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER vercel_app_domains_tombstone_264
BEFORE UPDATE OR DELETE ON vercel_app_domains
FOR EACH ROW EXECUTE FUNCTION enforce_vercel_app_domain_tombstone_264();

CREATE FUNCTION retire_vercel_app_domains_for_task_264() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE vercel_app_domains SET state='retired', retired_at=transaction_timestamp(), retired_reason='task_deleted'
     WHERE task_id=OLD.id AND state='active';
  ELSIF OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL THEN
    UPDATE vercel_app_domains SET state='retired', retired_at=transaction_timestamp(), retired_reason='task_archived'
     WHERE task_id=NEW.id AND state='active';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER tasks_retire_vercel_app_domains_264
AFTER UPDATE OF archived_at OR DELETE ON tasks
FOR EACH ROW EXECUTE FUNCTION retire_vercel_app_domains_for_task_264();

CREATE FUNCTION retire_vercel_app_domains_for_project_264() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE vercel_app_domains SET state='retired', retired_at=transaction_timestamp(), retired_reason='project_deleted'
     WHERE project_id=OLD.id AND state='active';
  ELSIF OLD.status = 'active' AND NEW.status <> 'active' THEN
    UPDATE vercel_app_domains SET state='retired', retired_at=transaction_timestamp(), retired_reason='project_archived'
     WHERE project_id=NEW.id AND state='active';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER projects_retire_vercel_app_domains_264
AFTER UPDATE OF status OR DELETE ON projects
FOR EACH ROW EXECUTE FUNCTION retire_vercel_app_domains_for_project_264();

CREATE TABLE vercel_app_domain_quarantine (
  site_domain_id UUID PRIMARY KEY,
  hostname TEXT NOT NULL,
  previous_status TEXT NOT NULL,
  previous_is_primary BOOLEAN NOT NULL,
  quarantined_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp()
);
CREATE FUNCTION enforce_vercel_app_domain_quarantine_264() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'vercel app domain quarantine records are immutable';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER vercel_app_domain_quarantine_immutable_264
BEFORE UPDATE OR DELETE ON vercel_app_domain_quarantine
FOR EACH ROW EXECUTE FUNCTION enforce_vercel_app_domain_quarantine_264();
