
DELETE FROM site_pages sp
USING sites s, project_files pf
WHERE sp.site_id = s.id
  AND s.root_file_id = pf.id
  AND pf.kind = 'generated_artifact'
  AND sp.path = '/'
  AND sp.html_storage_path = pf.storage_path
  AND s.active_publish_id IS NULL;

DELETE FROM sites s
USING project_files pf
WHERE s.root_file_id = pf.id
  AND pf.kind = 'generated_artifact'
  AND s.status = 'draft'
  AND s.active_publish_id IS NULL
  AND s.created_by IS NOT DISTINCT FROM pf.uploaded_by;
