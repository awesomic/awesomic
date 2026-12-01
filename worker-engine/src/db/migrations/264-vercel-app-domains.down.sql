DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM vercel_app_domains) THEN
    RAISE EXCEPTION 'cannot roll back vercel app domains after allocations exist';
  END IF;
  IF EXISTS (SELECT 1 FROM vercel_app_domain_quarantine) THEN
    RAISE EXCEPTION 'cannot roll back vercel app domain quarantine without audited reconciliation';
  END IF;
  DROP TRIGGER projects_retire_vercel_app_domains_264 ON projects;
  DROP TRIGGER tasks_retire_vercel_app_domains_264 ON tasks;
  DROP TABLE vercel_app_domain_quarantine;
  DROP TABLE vercel_app_domains;
  DROP FUNCTION enforce_vercel_app_domain_quarantine_264();
  DROP FUNCTION retire_vercel_app_domains_for_project_264();
  DROP FUNCTION retire_vercel_app_domains_for_task_264();
  DROP FUNCTION enforce_vercel_app_domain_tombstone_264();
  DROP FUNCTION enforce_vercel_app_domain_owner_264();
END $$;
