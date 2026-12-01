
WITH source_files AS (
  SELECT
    pf.id AS file_id,
    pf.project_id,
    pf.name,
    pf.storage_path,
    pf.source_run_id,
    pf.metadata,
    pf.uploaded_by,
    pf.created_at,
    pf.updated_at,
    lower(
      concat(
        left(
          coalesce(
            nullif(
              trim(both '-' from regexp_replace(
                regexp_replace(regexp_replace(pf.name, '\.html$', '', 'i'), '[^a-z0-9]+', '-', 'gi'),
                '-+',
                '-',
                'g'
              )),
              ''
            ),
            'site'
          ),
          15
        ),
        '-',
        replace(pf.id::text, '-', '')
      )
    ) AS slug
  FROM project_files pf
  WHERE pf.kind = 'generated_artifact'
    AND pf.deleted_at IS NULL
    AND pf.upload_status = 'active'
    AND pf.storage_path IS NOT NULL
    AND (pf.mime_type = 'text/html' OR lower(pf.name) LIKE '%.html')
    AND NOT EXISTS (
      SELECT 1
      FROM sites s
      WHERE s.project_id = pf.project_id
        AND s.root_file_id = pf.id
        AND s.status <> 'archived'
    )
),
inserted_sites AS (
  INSERT INTO sites (
    project_id,
    root_file_id,
    name,
    slug,
    status,
    search_indexing,
    created_by,
    created_at,
    updated_at
  )
  SELECT
    sf.project_id,
    sf.file_id,
    left(regexp_replace(sf.name, '\.html$', '', 'i'), 160),
    sf.slug,
    'draft',
    FALSE,
    sf.uploaded_by,
    sf.created_at,
    sf.updated_at
  FROM source_files sf
  ON CONFLICT (project_id, slug) DO NOTHING
  RETURNING id, root_file_id, slug
)
INSERT INTO site_domains (site_id, hostname, kind, status, is_primary, created_at, updated_at)
SELECT
  s.id,
  s.slug || '.localhost',
  'free_subdomain',
  'active',
  TRUE,
  NOW(),
  NOW()
FROM inserted_sites s
ON CONFLICT (hostname) DO NOTHING;

INSERT INTO site_pages (
  site_id,
  slug,
  path,
  title,
  source_run_id,
  source_phase,
  html_storage_path,
  sort_order,
  created_at,
  updated_at
)
SELECT
  s.id,
  'index',
  '/',
  'Home',
  pf.source_run_id,
  pf.metadata->>'artifactPhase',
  pf.storage_path,
  0,
  NOW(),
  NOW()
FROM sites s
JOIN project_files pf ON pf.id = s.root_file_id
WHERE pf.kind = 'generated_artifact'
  AND pf.deleted_at IS NULL
  AND pf.upload_status = 'active'
  AND (pf.mime_type = 'text/html' OR lower(pf.name) LIKE '%.html')
  AND NOT EXISTS (
    SELECT 1
    FROM site_pages sp
    WHERE sp.site_id = s.id
      AND sp.path = '/'
  );
