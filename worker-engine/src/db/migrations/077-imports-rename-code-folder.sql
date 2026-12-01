
ALTER TABLE imports DROP CONSTRAINT imports_type_check;

UPDATE imports SET type = 'file_folder' WHERE type = 'code_folder';

ALTER TABLE imports
  ADD CONSTRAINT imports_type_check
  CHECK (type IN ('figma','github','web_grab','file_folder','skill','design_system','project'));
