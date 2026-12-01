
WITH fallback_team AS (
  SELECT COALESCE(
    (
      SELECT u.team_id
      FROM users u
      WHERE u.team_id IS NOT NULL
      ORDER BY u.created_at ASC
      LIMIT 1
    ),
    (
      SELECT t.id
      FROM teams t
      ORDER BY t.created_at ASC
      LIMIT 1
    )
  ) AS team_id
),
task_team_candidates AS (
  SELECT
    t.id,
    COALESCE(author.team_id, fallback_team.team_id) AS team_id
  FROM tasks t
  CROSS JOIN fallback_team
  LEFT JOIN users author ON author.id = t.created_by
  WHERE t.team_id IS NULL
    AND t.project_id IS NULL
)
UPDATE tasks t
SET team_id = task_team_candidates.team_id
FROM task_team_candidates
WHERE t.id = task_team_candidates.id
  AND task_team_candidates.team_id IS NOT NULL;

INSERT INTO projects (team_id, name, slug, description, kind, visibility, status)
SELECT
  t.id,
  'Default Project',
  'default-project-' || LEFT(t.id::text, 8),
  'Imported tasks and generations created before Projects.',
  'inbox',
  'team',
  'active'
FROM teams t
WHERE NOT EXISTS (
  SELECT 1
  FROM projects p
  WHERE p.team_id = t.id
    AND p.kind = 'inbox'
);

UPDATE projects
SET name = 'Default Project',
    description = 'Imported tasks and generations created before Projects.',
    visibility = 'team',
    status = 'active'
WHERE kind = 'inbox';

UPDATE tasks t
SET project_id = p.id
FROM projects p
WHERE t.team_id = p.team_id
  AND p.kind = 'inbox'
  AND t.project_id IS NULL;

INSERT INTO chat_scopes (task_id, scope_kind, project_id)
SELECT t.id, 'project', t.project_id
FROM tasks t
WHERE t.project_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM chat_scopes cs
    WHERE cs.task_id = t.id
      AND cs.scope_kind = 'project'
  );

INSERT INTO project_messages (project_id, author_id, body, task_id, metadata, created_at, updated_at)
SELECT
  t.project_id,
  t.created_by,
  COALESCE(
    NULLIF(TRIM(t.title), ''),
    NULLIF(TRIM(first_message.content), ''),
    'Imported generation ' || LEFT(latest_completed_run.id::text, 8),
    'Imported task'
  ),
  t.id,
  jsonb_build_object('migration059Backfill', true),
  t.created_at,
  t.updated_at
FROM tasks t
LEFT JOIN LATERAL (
  SELECT tm.content
  FROM task_messages tm
  WHERE tm.task_id = t.id
    AND tm.role = 'user'
    AND tm.message_type = 'text'
  ORDER BY tm.created_at ASC
  LIMIT 1
) first_message ON true
LEFT JOIN LATERAL (
  SELECT r.id
  FROM runs r
  WHERE r.task_id = t.id
    AND r.status = 'completed'
  ORDER BY r.started_at DESC NULLS LAST, r.created_at DESC
  LIMIT 1
) latest_completed_run ON true
WHERE t.project_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM project_messages pm
    WHERE pm.task_id = t.id
      AND pm.deleted_at IS NULL
  );

WITH canonical_artifacts AS (
  SELECT
    r.id AS run_id,
    t.project_id,
    t.created_by,
    COALESCE(NULLIF(TRIM(t.title), ''), 'Generation ' || LEFT(r.id::text, 8)) AS task_title,
    chosen.phase AS artifact_phase,
    chosen.source_size_bytes,
    r.ended_at,
    r.created_at
  FROM runs r
  JOIN tasks t ON t.id = r.task_id
  JOIN LATERAL (
    SELECT
      s.phase,
      NULLIF(octet_length(html_artifact.html_content), 0) AS source_size_bytes
    FROM steps s
    LEFT JOIN LATERAL (
      SELECT artifact->'meta'->>'html_content' AS html_content
      FROM jsonb_array_elements(
        CASE
          WHEN jsonb_typeof(s.output->'artifacts') = 'array' THEN s.output->'artifacts'
          ELSE '[]'::jsonb
        END
      ) artifact
      WHERE artifact->>'artifact_type' = 'html'
        AND NULLIF(artifact->'meta'->>'html_content', '') IS NOT NULL
      LIMIT 1
    ) html_artifact ON true
    WHERE s.run_id = r.id
      AND s.status = 'completed'
      AND s.output ? 'artifact_path'
      AND NULLIF(TRIM(s.output->>'artifact_path'), '') IS NOT NULL
      AND (
        s.phase = 'polish'
        OR s.phase = 'revision_edit'
        OR s.phase = 'ui_design'
        OR s.phase = 'ui_design_p_index'
        OR s.phase = 'revision_edit_p_index'
        OR s.phase ~ '^revision_edit_p_'
        OR s.phase ~ '^ui_design_p_'
        OR s.phase ~ '^ui_design_v[0-9]+$'
        OR s.phase ~ '^ui_design_presentations_p_slide_[0-9]{2}$'
      )
    ORDER BY
      CASE
        WHEN s.phase = 'polish' THEN 0
        WHEN s.phase = 'revision_edit' THEN 1
        WHEN s.phase = 'ui_design' THEN 2
        WHEN s.phase = 'revision_edit_p_index' THEN 3
        WHEN s.phase = 'ui_design_p_index' THEN 4
        WHEN s.phase ~ '^revision_edit_p_' THEN 5
        WHEN s.phase ~ '^ui_design_p_' THEN 6
        WHEN s.phase = 'ui_design_presentations_p_slide_01' THEN 7
        WHEN s.phase ~ '^ui_design_presentations_p_slide_[0-9]{2}$' THEN 8
        WHEN s.phase ~ '^ui_design_v[0-9]+$' THEN 9
        ELSE 10
      END,
      s.ended_at DESC NULLS LAST,
      s.updated_at DESC
    LIMIT 1
  ) chosen ON true
  WHERE r.status = 'completed'
    AND t.project_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1
      FROM project_files pf
      WHERE pf.source_run_id = r.id
        AND pf.deleted_at IS NULL
    )
)
INSERT INTO project_files (
  project_id,
  kind,
  name,
  mime_type,
  size_bytes,
  storage_backend,
  storage_path,
  source_run_id,
  metadata,
  upload_status,
  uploaded_by,
  created_at,
  updated_at
)
SELECT
  ca.project_id,
  'generated_artifact',
  'Generation ' || ca.run_id::text || '.html',
  'text/html',
  ca.source_size_bytes,
  'local',
  ca.run_id::text || '/' || ca.artifact_phase || '/index.html',
  ca.run_id,
  jsonb_build_object('artifactPhase', ca.artifact_phase, 'migration059Backfill', true),
  'active',
  ca.created_by,
  COALESCE(ca.ended_at, ca.created_at, NOW()),
  COALESCE(ca.ended_at, ca.created_at, NOW())
FROM canonical_artifacts ca
WHERE NOT EXISTS (
  SELECT 1
  FROM project_files pf
  WHERE pf.project_id = ca.project_id
    AND pf.parent_folder_id IS NULL
    AND pf.deleted_at IS NULL
    AND LOWER(pf.name) = LOWER('Generation ' || ca.run_id::text || '.html')
);
