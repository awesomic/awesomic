
UPDATE video_projects
   SET excluded_video_models = ARRAY(
         SELECT denied.model_id
           FROM unnest(excluded_video_models) AS denied(model_id)
          WHERE denied.model_id <> ALL (
                  ARRAY['openai/sora-2-pro', 'google/veo-3.1', 'minimax/hailuo-2.3']::text[])
       )
 WHERE excluded_video_models
    && ARRAY['openai/sora-2-pro', 'google/veo-3.1', 'minimax/hailuo-2.3']::text[];

UPDATE video_graph_nodes n
   SET config = n.config - 'model'
  FROM video_projects p,
       (VALUES
          ('openai/sora-2-pro'::text, 'google/veo-3.1-fast'::text),
          ('google/veo-3.1', 'google/veo-3.1-fast'),
          ('minimax/hailuo-2.3', 'alibaba/wan-2.7')
       ) AS retired(model_id, replacement)
 WHERE n.node_type = 'video_generation'
   AND n.config->>'model' = retired.model_id
   AND p.id = n.video_project_id
   AND retired.replacement = ANY (p.excluded_video_models);

UPDATE video_graph_nodes n
   SET config = CASE
                  WHEN retired.replacement = 'google/veo-3.1-fast'
                   AND n.config ? 'seconds'
                   AND (n.config->>'seconds') !~ '^(4|6|8)$'
                  THEN jsonb_set(n.config, '{model}', to_jsonb(retired.replacement)) - 'seconds'
                  ELSE jsonb_set(n.config, '{model}', to_jsonb(retired.replacement))
                END
  FROM (VALUES
          ('openai/sora-2-pro'::text, 'google/veo-3.1-fast'::text),
          ('google/veo-3.1', 'google/veo-3.1-fast'),
          ('minimax/hailuo-2.3', 'alibaba/wan-2.7')
       ) AS retired(model_id, replacement)
 WHERE n.node_type = 'video_generation'
   AND n.config->>'model' = retired.model_id;

UPDATE video_graph_nodes n
   SET config = jsonb_set(n.config, '{model}', to_jsonb(retired.replacement))
  FROM (VALUES
          ('google/gemini-3.1-flash-image-preview'::text, 'google/gemini-3.1-flash-image'::text),
          ('google/gemini-3-pro-image-preview', 'google/gemini-3-pro-image')
       ) AS retired(model_id, replacement)
 WHERE n.node_type = 'image_generation'
   AND n.config->>'model' = retired.model_id;

UPDATE video_generation_jobs j
   SET model = retired.replacement
  FROM (VALUES
          ('openai/sora-2-pro'::text, 'google/veo-3.1-fast'::text),
          ('google/veo-3.1', 'google/veo-3.1-fast'),
          ('minimax/hailuo-2.3', 'alibaba/wan-2.7')
       ) AS retired(model_id, replacement)
 WHERE j.job_type = 'video'
   AND j.model = retired.model_id
   AND j.status IN ('queued', 'running', 'polling')
   AND j.provider_job_id IS NULL;
