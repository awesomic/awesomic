CREATE OR REPLACE FUNCTION clear_deleted_work_item_assignee() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 WITH changed AS (UPDATE work_items SET assignee_kind=NULL,assignee_user_id=NULL,version=version+1
 WHERE assignee_user_id=OLD.id RETURNING id,version)
 INSERT INTO work_item_events(work_item_id,type,version_after,after)
 SELECT id,'assigned',version,jsonb_build_object('assignee_kind',NULL,'assignee_user_id',NULL) FROM changed;
 RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS trg_clear_work_item_assignee ON users;
CREATE TRIGGER trg_clear_work_item_assignee BEFORE DELETE ON users
FOR EACH ROW EXECUTE FUNCTION clear_deleted_work_item_assignee();
