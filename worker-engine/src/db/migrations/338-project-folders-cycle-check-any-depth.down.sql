CREATE OR REPLACE FUNCTION check_folder_cycle() RETURNS TRIGGER AS $$
DECLARE cur UUID := NEW.parent_folder_id; guard INT := 0;
BEGIN
  WHILE cur IS NOT NULL AND guard < 100 LOOP
    IF cur = NEW.id THEN
      RAISE EXCEPTION 'cycle in project_folders: % -> %', NEW.id, NEW.parent_folder_id;
    END IF;
    SELECT parent_folder_id INTO cur FROM project_folders WHERE id = cur;
    guard := guard + 1;
  END LOOP;
  IF guard >= 100 THEN RAISE EXCEPTION 'folder depth >100, cycle suspected'; END IF;
  RETURN NEW;
END;$$ LANGUAGE plpgsql;
