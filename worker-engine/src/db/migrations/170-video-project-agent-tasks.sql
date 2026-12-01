
CREATE TABLE video_project_agent_tasks (
  video_project_id UUID PRIMARY KEY
    REFERENCES video_projects(id) ON DELETE CASCADE,
  task_id UUID NOT NULL UNIQUE
    REFERENCES tasks(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

WITH task_latest AS (
  SELECT DISTINCT ON (s.task_id)
         vp.id AS video_project_id,
         s.task_id,
         m.created_at
    FROM agent_sessions s
    JOIN tasks t ON t.id = s.task_id
    JOIN agent_messages m ON m.session_id = s.id AND m.role = 'user'
    JOIN video_projects vp
      ON vp.id::text = m.content->'videoContext'->>'videoProjectId'
     AND vp.team_id = t.team_id
   WHERE s.status <> 'archived'
   ORDER BY s.task_id, m.created_at DESC, m.id DESC
), project_latest AS (
  SELECT DISTINCT ON (video_project_id)
         video_project_id,
         task_id
    FROM task_latest
   ORDER BY video_project_id, created_at DESC, task_id
)
INSERT INTO video_project_agent_tasks (video_project_id, task_id)
SELECT video_project_id, task_id FROM project_latest;
