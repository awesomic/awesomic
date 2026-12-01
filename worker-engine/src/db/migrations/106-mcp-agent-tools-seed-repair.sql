WITH server_seed(slug, display_name, description, category, tags, source_kind, source_url, status) AS (
  VALUES
    (
      'browser',
      'Browser',
      'Let agents inspect web pages and capture screenshots during research and QA.',
      'Research',
      ARRAY['built-in', 'web', 'screenshots']::text[],
      'system',
      NULL,
      'active'
    ),
    (
      'imagegen',
      'Image Generation',
      'Generate, edit, and render images or videos for design artifacts.',
      'Design',
      ARRAY['built-in', 'images', 'video']::text[],
      'system',
      NULL,
      'active'
    ),
    (
      'deploy',
      'Deploy Preview',
      'Save generated HTML previews and screenshots for review.',
      'Publishing',
      ARRAY['built-in', 'preview', 'html']::text[],
      'system',
      NULL,
      'active'
    ),
    (
      'quality',
      'Quality Review',
      'Score generated artifacts and record structured quality reports.',
      'QA',
      ARRAY['built-in', 'quality', 'review']::text[],
      'system',
      NULL,
      'active'
    ),
    (
      'templates',
      'Templates',
      'Search and load Awesomic Studio design templates for agent-generated work.',
      'Design',
      ARRAY['built-in', 'templates', 'rag']::text[],
      'system',
      NULL,
      'active'
    )
),
upserted_servers AS (
  INSERT INTO mcp_servers (
    slug,
    display_name,
    description,
    category,
    tags,
    visibility,
    source_kind,
    source_url,
    status
  )
  SELECT
    slug,
    display_name,
    description,
    category,
    tags,
    'public',
    source_kind,
    source_url,
    status
  FROM server_seed
  ON CONFLICT (slug) DO UPDATE SET
    display_name = EXCLUDED.display_name,
    description = EXCLUDED.description,
    category = EXCLUDED.category,
    tags = EXCLUDED.tags,
    visibility = EXCLUDED.visibility,
    source_kind = EXCLUDED.source_kind,
    source_url = EXCLUDED.source_url,
    status = EXCLUDED.status
  RETURNING id, slug
),
version_seed(slug, version_label, transport_kind, endpoint_url, launch_config, settings_schema, secret_schema, tool_manifest, risk_level, validation_status, validation_report) AS (
  VALUES
    (
      'browser',
      'system',
      'stdio',
      NULL,
      '{"command":"bun","args":["run","src/tools/mcp-browser.ts"]}'::jsonb,
      '{}'::jsonb,
      '{}'::jsonb,
      '[{"name":"browse_url","label":"Browse URL","capability_class":"read","default_policy":"always_allow"},{"name":"screenshot_page","label":"Screenshot page","capability_class":"read","default_policy":"always_allow"}]'::jsonb,
      'medium',
      'passed',
      '{"seeded":true}'::jsonb
    ),
    (
      'imagegen',
      'system',
      'stdio',
      NULL,
      '{"command":"bun","args":["run","src/tools/mcp-imagegen.ts"]}'::jsonb,
      '{}'::jsonb,
      '{"OPENROUTER_API_KEY":{"label":"OpenRouter API key","required":false}}'::jsonb,
      '[{"name":"generate_image","label":"Generate image","capability_class":"draft","default_policy":"always_allow"},{"name":"edit_image","label":"Edit image","capability_class":"draft","default_policy":"always_allow"},{"name":"generate_video","label":"Generate video","capability_class":"draft","default_policy":"always_allow"}]'::jsonb,
      'medium',
      'passed',
      '{"seeded":true}'::jsonb
    ),
    (
      'deploy',
      'system',
      'stdio',
      NULL,
      '{"command":"bun","args":["run","src/tools/mcp-deploy.ts"]}'::jsonb,
      '{}'::jsonb,
      '{}'::jsonb,
      '[{"name":"deploy_preview","label":"Deploy preview","capability_class":"draft","default_policy":"always_allow"},{"name":"screenshot_page","label":"Screenshot preview","capability_class":"read","default_policy":"always_allow"}]'::jsonb,
      'medium',
      'passed',
      '{"seeded":true}'::jsonb
    ),
    (
      'quality',
      'system',
      'stdio',
      NULL,
      '{"command":"bun","args":["run","src/tools/mcp-quality.ts"]}'::jsonb,
      '{}'::jsonb,
      '{}'::jsonb,
      '[{"name":"score_html","label":"Score HTML","capability_class":"read","default_policy":"always_allow"},{"name":"score_clone_fidelity","label":"Score clone fidelity","capability_class":"read","default_policy":"always_allow"},{"name":"report_quality_review","label":"Report quality review","capability_class":"draft","default_policy":"always_allow"}]'::jsonb,
      'low',
      'passed',
      '{"seeded":true}'::jsonb
    ),
    (
      'templates',
      'system',
      'stdio',
      NULL,
      '{"command":"bun","args":["run","src/tools/mcp-templates-rag.ts"]}'::jsonb,
      '{}'::jsonb,
      '{}'::jsonb,
      '[{"name":"list_templates","label":"List templates","capability_class":"read","default_policy":"always_allow"},{"name":"get_template","label":"Get template","capability_class":"read","default_policy":"always_allow"},{"name":"search_templates","label":"Search templates","capability_class":"search","default_policy":"always_allow"}]'::jsonb,
      'low',
      'passed',
      '{"seeded":true}'::jsonb
    )
),
upserted_versions AS (
  INSERT INTO mcp_server_versions (
    server_id,
    version_label,
    protocol_version,
    transport_kind,
    endpoint_url,
    launch_config,
    settings_schema,
    secret_schema,
    tool_manifest,
    content_digest,
    registry_name,
    registry_metadata,
    risk_level,
    validation_status,
    validation_report
  )
  SELECT
    s.id,
    vs.version_label,
    '2025-06-18',
    vs.transport_kind,
    vs.endpoint_url,
    vs.launch_config,
    vs.settings_schema,
    vs.secret_schema,
    vs.tool_manifest,
    'seed:' || vs.slug || ':' || vs.version_label,
    NULL,
    '{}'::jsonb,
    vs.risk_level,
    vs.validation_status,
    vs.validation_report
  FROM version_seed vs
  JOIN upserted_servers s ON s.slug = vs.slug
  ON CONFLICT (server_id, version_label) DO UPDATE SET
    protocol_version = EXCLUDED.protocol_version,
    transport_kind = EXCLUDED.transport_kind,
    endpoint_url = EXCLUDED.endpoint_url,
    launch_config = EXCLUDED.launch_config,
    settings_schema = EXCLUDED.settings_schema,
    secret_schema = EXCLUDED.secret_schema,
    tool_manifest = EXCLUDED.tool_manifest,
    content_digest = EXCLUDED.content_digest,
    registry_name = EXCLUDED.registry_name,
    registry_metadata = EXCLUDED.registry_metadata,
    risk_level = EXCLUDED.risk_level,
    validation_status = EXCLUDED.validation_status,
    validation_report = EXCLUDED.validation_report
  RETURNING id, server_id
)
SELECT COUNT(*) FROM upserted_versions;

UPDATE mcp_servers s
   SET latest_version_id = v.id
  FROM mcp_server_versions v
 WHERE v.server_id = s.id
   AND (
     (s.slug IN ('browser', 'deploy', 'imagegen', 'quality', 'templates') AND v.version_label = 'system')
   );

INSERT INTO mcp_stats (server_id)
SELECT id FROM mcp_servers
ON CONFLICT (server_id) DO NOTHING;
