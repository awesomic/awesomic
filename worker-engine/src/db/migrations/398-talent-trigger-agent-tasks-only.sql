SET LOCAL lock_timeout = '5s';
CREATE OR REPLACE FUNCTION tasks_mark_marketplace_task() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  talent_team UUID;
BEGIN
  IF NEW.project_id IS NOT NULL AND NEW.created_by IS NOT NULL
     AND NEW.marketplace_task_id IS NULL AND NEW.source = 'agent' AND NEW.kind = 'agent' THEN
    SELECT mt.marketplace_task_id INTO NEW.marketplace_task_id
      FROM marketplace_tasks mt JOIN tasks ht ON ht.id = mt.task_id
     WHERE mt.primary_talent_user_id = NEW.created_by AND ht.project_id = NEW.project_id
     ORDER BY mt.synced_at DESC, mt.marketplace_task_id DESC LIMIT 1;
    IF NEW.marketplace_task_id IS NOT NULL THEN
      talent_team := talent_chat_team_id(NEW.project_id, NEW.created_by);
      IF talent_team IS NOT NULL THEN
        NEW.team_id := talent_team;
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
