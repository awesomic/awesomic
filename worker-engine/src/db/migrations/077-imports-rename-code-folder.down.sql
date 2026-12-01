
ALTER TABLE imports DROP CONSTRAINT imports_type_check;

UPDATE imports SET type = 'code_folder' WHERE type = 'file_folder';

ALTER TABLE imports
  ADD CONSTRAINT imports_type_check
  CHECK (type IN ('figma','github','web_grab','code_folder','skill','design_system','project'));
