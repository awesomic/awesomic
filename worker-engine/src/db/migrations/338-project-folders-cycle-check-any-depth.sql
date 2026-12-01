CREATE OR REPLACE FUNCTION check_folder_cycle() RETURNS TRIGGER AS $$
DECLARE cur UUID := NEW.parent_folder_id; walked UUID[] := '{}';
BEGIN
  WHILE cur IS NOT NULL LOOP
    IF cur = NEW.id THEN
      RAISE EXCEPTION 'cycle in project_folders: % -> %', NEW.id, NEW.parent_folder_id;
    END IF;
    IF cur = ANY(walked) THEN
      RAISE EXCEPTION 'cycle in project_folders: % would sit under the folder loop at %', NEW.id, cur;
    END IF;
    walked := walked || cur;
    SELECT parent_folder_id INTO cur FROM project_folders WHERE id = cur;
  END LOOP;
  RETURN NEW;
END;$$ LANGUAGE plpgsql;
