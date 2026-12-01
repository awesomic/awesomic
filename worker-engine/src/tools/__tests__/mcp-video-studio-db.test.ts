import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "../../__tests__/setup.ts";
import {
  VIDEO_GRAPH_CONFLICT_CODE,
  VIDEO_GRAPH_IDEMPOTENCY_CONFLICT_CODE,
  type VideoStudioEditRequest,
} from "../../video-studio/agent-mutations.ts";
import {
  assertTaskCanAccessProject,
  createDbVideoStudioToolExecutor,
  parseAndExecuteVideoStudioBrokerAction,
} from "../mcp-video-studio.ts";

const DB_AVAILABLE = await isDbReachable();
const describeWithDb = DB_AVAILABLE ? describe : describe.skip;

const createdTeamIds: string[] = [];
const createdTaskIds: string[] = [];
const createdUserIds: string[] = [];
const createdProjectIds: string[] = [];

async function seedTeam(pool: PgPool): Promise<string> {
  const teamId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'vs', $2)`, [teamId, `vs-${teamId}`]);
  createdTeamIds.push(teamId);
  return teamId;
}

async function seedUser(pool: PgPool, teamId: string): Promise<string> {
  const userId = randomUUID();
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'vs', $3)`, [
    userId,
    `vs-${userId}@test.local`,
    teamId,
  ]);
  createdUserIds.push(userId);
  return userId;
}

async function seedTask(pool: PgPool, teamId: string, userId: string): Promise<string> {
  const taskId = randomUUID();
  await pool.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'vs task', $2, $3)`, [
    taskId,
    teamId,
    userId,
  ]);
  createdTaskIds.push(taskId);
  return taskId;
}

async function seedVideoProject(pool: PgPool, teamId: string, userId: string): Promise<string> {
  const projectId = randomUUID();
  await pool.query(`INSERT INTO video_projects (id, team_id, title, created_by) VALUES ($1, $2, 'vs video', $3)`, [
    projectId,
    teamId,
    userId,
  ]);
  createdProjectIds.push(projectId);
  return projectId;
}

async function seedScope(pool: PgPool): Promise<{ taskId: string; projectId: string }> {
  const teamId = await seedTeam(pool);
  const userId = await seedUser(pool, teamId);
  const taskId = await seedTask(pool, teamId, userId);
  const projectId = await seedVideoProject(pool, teamId, userId);
  await bindProjectToTask(pool, taskId, projectId);
  return { taskId, projectId };
}

async function bindProjectToTask(pool: PgPool, taskId: string, projectId: string): Promise<void> {
  const sessionId = randomUUID();
  await pool.query(`INSERT INTO agent_sessions (id, task_id, cwd_path) VALUES ($1, $2, '/tmp/video-studio-test')`, [
    sessionId,
    taskId,
  ]);
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
     VALUES ($1, $2, 1, 'user', 'message', $3::jsonb)`,
    [
      randomUUID(),
      sessionId,
      JSON.stringify({
        type: "message",
        role: "user",
        text: "edit video",
        videoContext: { videoProjectId: projectId },
      }),
    ],
  );
}

async function seedGraph(
  pool: PgPool,
  projectId: string,
  videoModel = "google/veo-3.1-lite",
): Promise<{
  textId: string;
  shotId: string;
  sequenceId: string;
  takeA: string;
  takeB: string;
}> {
  const textId = randomUUID();
  const shotId = randomUUID();
  const sequenceId = randomUUID();
  await pool.query(
    `INSERT INTO video_graph_nodes (id, video_project_id, node_type, position, config)
     VALUES ($1, $4, 'text_input', '{"x":0,"y":0}'::jsonb, '{"prompt":"old"}'::jsonb),
            ($2, $4, 'video_generation', '{"x":0,"y":400}'::jsonb, $5::jsonb),
            ($3, $4, 'clip_sequence', '{"x":500,"y":400}'::jsonb, '{"clipAssetIds":[]}'::jsonb)`,
    [textId, shotId, sequenceId, projectId, JSON.stringify({ seconds: 4, model: videoModel })],
  );
  await pool.query(
    `INSERT INTO video_graph_edges
       (video_project_id, source_node_id, source_handle, target_node_id, target_handle)
     VALUES ($1, $2, 'out', $3, 'prompt'), ($1, $3, 'out', $4, 'clip')`,
    [projectId, textId, shotId, sequenceId],
  );
  const takeA = randomUUID();
  const takeB = randomUUID();
  await pool.query(
    `INSERT INTO video_assets (id, video_project_id, node_id, kind, storage_path, mime_type, size_bytes)
     VALUES ($1, $3, $4, 'generated_clip', $5, 'video/mp4', 1),
            ($2, $3, $4, 'generated_clip', $6, 'video/mp4', 1)`,
    [takeA, takeB, projectId, shotId, `clips/${takeA}.mp4`, `clips/${takeB}.mp4`],
  );
  await pool.query(
    `UPDATE video_graph_nodes
        SET config = jsonb_build_object('clipAssetIds', ARRAY[$2::text], 'clipsCurated', true)
      WHERE id = $1`,
    [sequenceId, takeA],
  );
  return { textId, shotId, sequenceId, takeA, takeB };
}

describeWithDb("Video Studio MCP semantic DB executor", () => {
  let pool: PgPool;

  afterAll(async () => {
    if (!DB_AVAILABLE) return;
    const db = pool ?? (await getTestPool());
    if (createdProjectIds.length)
      await db.query(`DELETE FROM video_projects WHERE id = ANY($1::uuid[])`, [createdProjectIds]);
    if (createdTaskIds.length) await db.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [createdTaskIds]);
    if (createdUserIds.length) await db.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [createdUserIds]);
    if (createdTeamIds.length) await db.query(`DELETE FROM teams WHERE id = ANY($1::uuid[])`, [createdTeamIds]);
  });

  test("team scope rejects cross-team edits before any graph write", async () => {
    pool = await getTestPool();
    const scopeA = await seedScope(pool);
    const scopeB = await seedScope(pool);
    const graph = await seedGraph(pool, scopeB.projectId);
    const executor = createDbVideoStudioToolExecutor({ pool, taskId: scopeA.taskId });

    await expect(
      executor.applyEdit({
        videoProjectId: scopeB.projectId,
        baseRevision: 0,
        clientMutationId: randomUUID(),
        operations: [{ op: "delete_node", nodeId: graph.textId }],
      }),
    ).rejects.toThrow("outside this task's team scope");
    await expect(
      executor.runNode({
        videoProjectId: scopeB.projectId,
        nodeId: graph.shotId,
        baseRevision: 0,
        clientMutationId: randomUUID(),
      }),
    ).rejects.toThrow("outside this task's team scope");

    const node = await pool.query(`SELECT 1 FROM video_graph_nodes WHERE id = $1`, [graph.textId]);
    expect(node.rows).toHaveLength(1);
    await expect(assertTaskCanAccessProject(pool, scopeB.taskId, scopeB.projectId)).resolves.toBeUndefined();
  });

  test("task scope rejects an unselected project even when it belongs to the same team", async () => {
    pool = await getTestPool();
    const scope = await seedScope(pool);
    const team = await pool.query<{ team_id: string; created_by: string }>(
      `SELECT team_id, created_by FROM video_projects WHERE id = $1`,
      [scope.projectId],
    );
    const projectOwner = team.rows[0];
    if (!projectOwner) throw new Error("seed project owner is missing");
    const otherProjectId = await seedVideoProject(pool, projectOwner.team_id, projectOwner.created_by);
    const executor = createDbVideoStudioToolExecutor({ pool, taskId: scope.taskId });

    await expect(
      executor.applyEdit({
        videoProjectId: otherProjectId,
        baseRevision: 0,
        clientMutationId: randomUUID(),
        operations: [
          {
            op: "add_node",
            node: { id: randomUUID(), nodeType: "text_input", position: { x: 0, y: 0 }, config: {} },
          },
        ],
      }),
    ).rejects.toThrow("not selected in this task's agent session scope");
    await expect(executor.inspectProject({ videoProjectId: otherProjectId })).rejects.toThrow(
      "not selected in this task's agent session scope",
    );
    await expect(
      executor.exportSequence({
        videoProjectId: otherProjectId,
        baseRevision: 0,
        clientMutationId: randomUUID(),
      }),
    ).rejects.toThrow("not selected in this task's agent session scope");
  });

  test("run and export actions enqueue existing jobs once without invoking a provider", async () => {
    pool = await getTestPool();
    const scope = await seedScope(pool);
    const graph = await seedGraph(pool, scope.projectId);
    await pool.query(
      `UPDATE video_graph_nodes
          SET config = jsonb_build_object('seconds', 4, 'model', 'google/veo-3.1-lite')
        WHERE id = $1`,
      [graph.shotId],
    );
    const executor = createDbVideoStudioToolExecutor({ pool, taskId: scope.taskId });
    const runRequest = {
      videoProjectId: scope.projectId,
      nodeId: graph.shotId,
      baseRevision: 0,
      clientMutationId: randomUUID(),
    };
    const queued = (await executor.runNode(runRequest)) as {
      job_id: string;
      status: string;
      job_type: string;
      idempotent_replay: boolean;
    };
    expect(queued).toMatchObject({ status: "queued", job_type: "video", idempotent_replay: false });
    const replay = await executor.runNode(runRequest);
    expect(replay).toEqual({ ...queued, idempotent_replay: true });
    const runJobs = await pool.query<{ model: string; input: unknown }>(
      `SELECT model, input FROM video_generation_jobs WHERE video_project_id = $1 AND node_id = $2`,
      [scope.projectId, graph.shotId],
    );
    expect(runJobs.rows).toHaveLength(1);
    expect(runJobs.rows[0]?.model).toBe("google/veo-3.1-lite");
    expect(runJobs.rows[0]?.input).toMatchObject({ prompt: "old", seconds: 4 });

    const exportRequest = {
      videoProjectId: scope.projectId,
      baseRevision: 0,
      clientMutationId: randomUUID(),
    };
    const exported = (await executor.exportSequence(exportRequest)) as {
      job_id: string;
      status: string;
      job_type: string;
      idempotent_replay: boolean;
    };
    expect(exported).toMatchObject({ status: "queued", job_type: "export", idempotent_replay: false });
    expect(await executor.exportSequence(exportRequest)).toEqual({ ...exported, idempotent_replay: true });
    const exportJobs = await pool.query<{ input: unknown }>(
      `SELECT input FROM video_generation_jobs WHERE video_project_id = $1 AND job_type = 'export'`,
      [scope.projectId],
    );
    expect(exportJobs.rows).toHaveLength(1);
    expect(exportJobs.rows[0]?.input).toMatchObject({ graphRevision: 0 });
  });

  test("agent Run rejects an unsupported Veo duration without writing a job or receipt", async () => {
    pool = await getTestPool();
    const scope = await seedScope(pool);
    const graph = await seedGraph(pool, scope.projectId);
    await pool.query(
      `UPDATE video_graph_nodes
          SET config = jsonb_build_object('seconds', 5, 'model', 'google/veo-3.1-lite')
        WHERE id = $1`,
      [graph.shotId],
    );
    const executor = createDbVideoStudioToolExecutor({ pool, taskId: scope.taskId });
    const mutationId = randomUUID();

    await expect(
      executor.runNode({
        videoProjectId: scope.projectId,
        nodeId: graph.shotId,
        baseRevision: 0,
        clientMutationId: mutationId,
      }),
    ).rejects.toThrow("supports clip durations of 4, 6, or 8 seconds; received 5");

    const jobs = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM video_generation_jobs WHERE video_project_id = $1 AND node_id = $2`,
      [scope.projectId, graph.shotId],
    );
    expect(jobs.rows[0]?.count).toBe("0");
    const receipts = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM video_graph_mutation_receipts
        WHERE video_project_id = $1 AND client_mutation_id = $2`,
      [scope.projectId, mutationId],
    );
    expect(receipts.rows[0]?.count).toBe("0");
  });

  test("agent Run rejects a project-excluded model without writing a job or receipt", async () => {
    pool = await getTestPool();
    const scope = await seedScope(pool);
    const graph = await seedGraph(pool, scope.projectId);
    await pool.query(
      `UPDATE video_projects SET excluded_video_models = ARRAY['google/veo-3.1-lite']::text[] WHERE id = $1`,
      [scope.projectId],
    );
    await pool.query(
      `UPDATE video_graph_nodes
          SET config = jsonb_build_object('prompt', 'Moving water', 'seconds', 4, 'model', 'google/veo-3.1-lite')
        WHERE id = $1`,
      [graph.shotId],
    );
    const executor = createDbVideoStudioToolExecutor({ pool, taskId: scope.taskId });
    const mutationId = randomUUID();

    await expect(
      executor.runNode({
        videoProjectId: scope.projectId,
        nodeId: graph.shotId,
        baseRevision: 0,
        clientMutationId: mutationId,
      }),
    ).rejects.toMatchObject({ code: "VIDEO_MODEL_EXCLUDED" });

    const [jobs, receipts] = await Promise.all([
      pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM video_generation_jobs WHERE video_project_id = $1`,
        [scope.projectId],
      ),
      pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM video_graph_mutation_receipts
          WHERE video_project_id = $1 AND client_mutation_id = $2`,
        [scope.projectId, mutationId],
      ),
    ]);
    expect(jobs.rows[0]?.count).toBe("0");
    expect(receipts.rows[0]?.count).toBe("0");
  });

  test("arbitrary stable MCP mutation keys replay and conflict deterministically", async () => {
    pool = await getTestPool();
    const scope = await seedScope(pool);
    const graph = await seedGraph(pool, scope.projectId);
    const executor = createDbVideoStudioToolExecutor({ pool, taskId: scope.taskId });
    const agentAuthoredKey = "00000000-0000-c234-d345-000000000001";
    const runInput = {
      video_project_id: scope.projectId,
      node_id: graph.shotId,
      base_revision: 0,
      client_mutation_id: agentAuthoredKey,
      confirm_generation: true as const,
    };

    const queued = (await parseAndExecuteVideoStudioBrokerAction(executor, "run_video_studio_node", runInput)) as {
      job_id: string;
      idempotent_replay: boolean;
    };
    expect(queued.idempotent_replay).toBe(false);
    await expect(parseAndExecuteVideoStudioBrokerAction(executor, "run_video_studio_node", runInput)).resolves.toEqual({
      ...queued,
      idempotent_replay: true,
    });
    await expect(
      parseAndExecuteVideoStudioBrokerAction(executor, "export_video_studio_sequence", {
        video_project_id: scope.projectId,
        base_revision: 0,
        client_mutation_id: agentAuthoredKey,
        confirm_export: true,
      }),
    ).rejects.toMatchObject({ code: VIDEO_GRAPH_IDEMPOTENCY_CONFLICT_CODE });

    const receipts = await pool.query<{ client_mutation_id: string }>(
      `SELECT client_mutation_id::text FROM video_graph_mutation_receipts WHERE video_project_id = $1`,
      [scope.projectId],
    );
    expect(receipts.rows).toHaveLength(1);
    expect(receipts.rows[0]?.client_mutation_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  test("native text -> image -> first-frame video -> sequence chain resolves canonical job inputs", async () => {
    pool = await getTestPool();
    const scope = await seedScope(pool);
    const textId = randomUUID();
    const imageNodeId = randomUUID();
    const videoNodeId = randomUUID();
    const sequenceNodeId = randomUUID();
    await pool.query(
      `INSERT INTO video_graph_nodes (id, video_project_id, node_type, position, config)
       VALUES ($1, $5, 'text_input', '{"x":0,"y":0}'::jsonb, '{"text":"Neon studio title"}'::jsonb),
              ($2, $5, 'image_generation', '{"x":0,"y":200}'::jsonb, '{"aspect_ratio":"9:16","model":"google/gemini-3.1-flash-image"}'::jsonb),
              ($3, $5, 'video_generation', '{"x":0,"y":500}'::jsonb, '{"seconds":4,"model":"google/veo-3.1-lite"}'::jsonb),
              ($4, $5, 'clip_sequence', '{"x":500,"y":500}'::jsonb, '{}'::jsonb)`,
      [textId, imageNodeId, videoNodeId, sequenceNodeId, scope.projectId],
    );
    await pool.query(
      `INSERT INTO video_graph_edges
         (video_project_id, source_node_id, source_handle, target_node_id, target_handle)
       VALUES ($1, $2, 'out', $3, 'prompt'),
              ($1, $2, 'out', $4, 'prompt'),
              ($1, $3, 'out', $4, 'first_frame'),
              ($1, $4, 'out', $5, 'clip')`,
      [scope.projectId, textId, imageNodeId, videoNodeId, sequenceNodeId],
    );
    const executor = createDbVideoStudioToolExecutor({ pool, taskId: scope.taskId });
    const imageRun = (await executor.runNode({
      videoProjectId: scope.projectId,
      nodeId: imageNodeId,
      baseRevision: 0,
      clientMutationId: randomUUID(),
    })) as { job_id: string };
    const imageJob = await pool.query<{ model: string; input: Record<string, unknown> }>(
      `SELECT model, input FROM video_generation_jobs WHERE id = $1`,
      [imageRun.job_id],
    );
    expect(imageJob.rows[0]?.model).toBe("google/gemini-3.1-flash-image");
    expect(imageJob.rows[0]?.input).toMatchObject({ prompt: "Neon studio title", aspect_ratio: "9:16" });

    const imageAssetId = randomUUID();
    await pool.query(
      `INSERT INTO video_assets (id, video_project_id, node_id, kind, storage_path, mime_type, size_bytes)
       VALUES ($1, $2, $3, 'generated_image', $4, 'image/png', 1)`,
      [imageAssetId, scope.projectId, imageNodeId, `images/${imageAssetId}.png`],
    );
    await pool.query(
      `UPDATE video_generation_jobs SET status = 'completed', result_asset_id = $2, updated_at = NOW() WHERE id = $1`,
      [imageRun.job_id, imageAssetId],
    );

    const videoRun = (await executor.runNode({
      videoProjectId: scope.projectId,
      nodeId: videoNodeId,
      baseRevision: 0,
      clientMutationId: randomUUID(),
    })) as { job_id: string };
    const videoJob = await pool.query<{ model: string; input: Record<string, unknown> }>(
      `SELECT model, input FROM video_generation_jobs WHERE id = $1`,
      [videoRun.job_id],
    );
    expect(videoJob.rows[0]?.model).toBe("google/veo-3.1-lite");
    expect(videoJob.rows[0]?.input).toMatchObject({
      prompt: "Neon studio title",
      firstFrameAssetId: imageAssetId,
      seconds: 4,
    });
    expect(videoJob.rows[0]?.input.referenceImageAssetIds).toBeUndefined();

    const clipAssetId = randomUUID();
    await pool.query(
      `INSERT INTO video_assets
         (id, video_project_id, node_id, kind, storage_path, mime_type, size_bytes, duration_seconds)
       VALUES ($1, $2, $3, 'generated_clip', $4, 'video/mp4', 1, 5)`,
      [clipAssetId, scope.projectId, videoNodeId, `clips/${clipAssetId}.mp4`],
    );
    await pool.query(
      `UPDATE video_generation_jobs SET status = 'completed', result_asset_id = $2, updated_at = NOW() WHERE id = $1`,
      [videoRun.job_id, clipAssetId],
    );
    await executor.applyEdit({
      videoProjectId: scope.projectId,
      baseRevision: 0,
      clientMutationId: randomUUID(),
      operations: [{ op: "select_take", sequenceNodeId, shotId: videoNodeId, assetId: clipAssetId }],
    });
    const inspected = (await executor.inspectProject({ videoProjectId: scope.projectId })) as {
      nodes: Array<{ id: string; config: Record<string, unknown> }>;
    };
    expect(inspected.nodes.find((node) => node.id === sequenceNodeId)?.config).toMatchObject({
      clipAssetIds: [clipAssetId],
      clipsCurated: true,
    });
    await expect(
      executor.exportSequence({
        videoProjectId: scope.projectId,
        baseRevision: 1,
        clientMutationId: randomUUID(),
      }),
    ).resolves.toMatchObject({ job_type: "export", status: "queued" });
  });

  test("native run rejects unsupported reference wiring before a job is queued", async () => {
    pool = await getTestPool();
    const scope = await seedScope(pool);
    const graph = await seedGraph(pool, scope.projectId);
    const imageNodeId = randomUUID();
    const imageAssetId = randomUUID();
    await pool.query(
      `INSERT INTO video_graph_nodes (id, video_project_id, node_type, position, config)
       VALUES ($1, $2, 'image_generation', '{"x":0,"y":200}'::jsonb, '{"prompt":"reference"}'::jsonb)`,
      [imageNodeId, scope.projectId],
    );
    await pool.query(
      `INSERT INTO video_assets (id, video_project_id, node_id, kind, storage_path, mime_type, size_bytes)
       VALUES ($1, $2, $3, 'generated_image', $4, 'image/png', 1)`,
      [imageAssetId, scope.projectId, imageNodeId, `images/${imageAssetId}.png`],
    );
    await pool.query(
      `INSERT INTO video_graph_edges
         (video_project_id, source_node_id, source_handle, target_node_id, target_handle)
       VALUES ($1, $2, 'out', $3, 'reference')`,
      [scope.projectId, imageNodeId, graph.shotId],
    );
    const executor = createDbVideoStudioToolExecutor({ pool, taskId: scope.taskId });

    await expect(
      executor.runNode({
        videoProjectId: scope.projectId,
        nodeId: graph.shotId,
        baseRevision: 0,
        clientMutationId: randomUUID(),
      }),
    ).rejects.toThrow("does not support reference image input");
    const jobs = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM video_generation_jobs WHERE video_project_id = $1`,
      [scope.projectId],
    );
    expect(jobs.rows[0]?.count).toBe("0");
  });

  test("inspect preserves active jobs and exposes recent terminal success/failure details", async () => {
    pool = await getTestPool();
    const scope = await seedScope(pool);
    const graph = await seedGraph(pool, scope.projectId);
    const activeJobId = randomUUID();
    const completedJobId = randomUUID();
    const failedJobId = randomUUID();
    await pool.query(
      `UPDATE video_projects
          SET excluded_video_models = ARRAY['bytedance/seedance-2.0', 'bytedance/seedance-2.0-fast']::text[],
              final_export_asset_id = $2
        WHERE id = $1`,
      [scope.projectId, graph.takeA],
    );
    await pool.query(
      `UPDATE video_assets
          SET metadata = jsonb_build_object(
            'quality_report',
            jsonb_build_object(
              'overall_verdict', 'PASS',
              'review_mode', 'visual',
              'evidence_frames', jsonb_build_array(jsonb_build_object('at_seconds', 0))
            )
          )
        WHERE id = $1`,
      [graph.takeA],
    );
    await pool.query(
      `INSERT INTO video_generation_jobs
         (id, video_project_id, node_id, job_type, status, model, cost_usd, result_asset_id, error, updated_at)
       VALUES ($1, $4, $5, 'video', 'running', 'google/veo-3.1-lite', 0.12, NULL, NULL, NOW() - INTERVAL '2 seconds'),
              ($2, $4, NULL, 'export', 'completed', NULL, 0.01, $6, NULL, NOW() - INTERVAL '1 second'),
              ($3, $4, NULL, 'export', 'failed', NULL, NULL, NULL, 'export failed visibly', NOW())`,
      [activeJobId, completedJobId, failedJobId, scope.projectId, graph.shotId, graph.takeA],
    );
    const executor = createDbVideoStudioToolExecutor({ pool, taskId: scope.taskId });
    const inspected = (await executor.inspectProject({ videoProjectId: scope.projectId })) as {
      excluded_video_models: string[];
      final_export: {
        asset_id: string;
        quality_report: Record<string, unknown>;
      } | null;
      active_jobs: Array<{ id: string; status: string; model: string | null; cost_usd: string | number | null }>;
      recent_terminal_jobs: Array<{
        id: string;
        status: string;
        result_asset_id: string | null;
        error: string | null;
        model: string | null;
        cost_usd: string | number | null;
      }>;
    };

    expect(inspected.excluded_video_models).toEqual(["bytedance/seedance-2.0", "bytedance/seedance-2.0-fast"]);
    expect(inspected.final_export).toEqual({
      asset_id: graph.takeA,
      quality_report: {
        overall_verdict: "PASS",
        review_mode: "visual",
        evidence_frames: [{ at_seconds: 0 }],
      },
    });
    expect(inspected.active_jobs).toContainEqual(
      expect.objectContaining({
        id: activeJobId,
        status: "running",
        model: "google/veo-3.1-lite",
        cost_usd: "0.120000",
      }),
    );
    expect(inspected.recent_terminal_jobs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: completedJobId,
          status: "completed",
          result_asset_id: graph.takeA,
          error: null,
        }),
        expect.objectContaining({
          id: failedJobId,
          status: "failed",
          result_asset_id: null,
          error: "export failed visibly",
        }),
      ]),
    );
  });

  test("run/export actions reject stale revisions, invalid targets, and in-flight duplicates", async () => {
    pool = await getTestPool();
    const scope = await seedScope(pool);
    const graph = await seedGraph(pool, scope.projectId);
    const executor = createDbVideoStudioToolExecutor({ pool, taskId: scope.taskId });

    await expect(
      executor.runNode({
        videoProjectId: scope.projectId,
        nodeId: graph.shotId,
        baseRevision: 1,
        clientMutationId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: VIDEO_GRAPH_CONFLICT_CODE, currentRevision: 0 });
    await expect(
      executor.runNode({
        videoProjectId: scope.projectId,
        nodeId: graph.textId,
        baseRevision: 0,
        clientMutationId: randomUUID(),
      }),
    ).rejects.toThrow("cannot generate");

    await executor.runNode({
      videoProjectId: scope.projectId,
      nodeId: graph.shotId,
      baseRevision: 0,
      clientMutationId: randomUUID(),
    });
    await expect(
      executor.runNode({
        videoProjectId: scope.projectId,
        nodeId: graph.shotId,
        baseRevision: 0,
        clientMutationId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "JOB_ALREADY_IN_FLIGHT" });

    const emptyScope = await seedScope(pool);
    const emptyExecutor = createDbVideoStudioToolExecutor({ pool, taskId: emptyScope.taskId });
    await expect(
      emptyExecutor.exportSequence({
        videoProjectId: emptyScope.projectId,
        baseRevision: 0,
        clientMutationId: randomUUID(),
      }),
    ).rejects.toThrow("add at least one generated clip");
  });

  test("preview is side-effect free; apply is revisioned, idempotent, and preserves stable shot ids", async () => {
    pool = await getTestPool();
    const scope = await seedScope(pool);
    const graph = await seedGraph(pool, scope.projectId, "bytedance/seedance-2.0-fast");
    const referenceNodeId = randomUUID();
    const mutationId = randomUUID();
    const request: VideoStudioEditRequest = {
      videoProjectId: scope.projectId,
      baseRevision: 0,
      clientMutationId: mutationId,
      focusShotId: graph.shotId,
      operations: [
        { op: "update_node", nodeId: graph.textId, patch: { config: { text: "new" } } },
        {
          op: "add_node",
          node: {
            id: referenceNodeId,
            nodeType: "image_generation",
            position: { x: 300, y: 200 },
            config: { prompt: "reference still" },
          },
        },
        { op: "connect_reference", sourceNodeId: referenceNodeId, targetShotId: graph.shotId },
        {
          op: "select_take",
          sequenceNodeId: graph.sequenceId,
          shotId: graph.shotId,
          assetId: graph.takeB,
        },
      ],
    };
    const notifications: Array<{ videoProjectId: string; currentRevision: number; focusShotId: string | null }> = [];
    const executor = createDbVideoStudioToolExecutor({
      pool,
      taskId: scope.taskId,
      onGraphUpdated: async (notification) => {
        notifications.push(notification);
      },
    });

    const inspected = (await executor.inspectProject({ videoProjectId: scope.projectId })) as {
      current_revision: number;
      nodes: Array<{ id: string }>;
      assets: Array<{ id: string }>;
      active_jobs: unknown[];
    };
    expect(inspected.current_revision).toBe(0);
    expect(inspected.nodes.map((node) => node.id)).toContain(graph.shotId);
    expect(inspected.assets.map((asset) => asset.id)).toEqual(expect.arrayContaining([graph.takeA, graph.takeB]));
    expect(inspected.active_jobs).toEqual([]);

    const preview = (await executor.previewEdit(request)) as {
      current_revision: number;
      after: { node_count: number };
    };
    expect(preview).toMatchObject({ current_revision: 0, focus_shot_id: graph.shotId });
    expect(preview.after.node_count).toBe(4);
    const unchanged = await pool.query<{ graph_revision: string; count: string }>(
      `SELECT p.graph_revision::text, COUNT(n.id)::text AS count
         FROM video_projects p LEFT JOIN video_graph_nodes n ON n.video_project_id = p.id
        WHERE p.id = $1 GROUP BY p.graph_revision`,
      [scope.projectId],
    );
    expect(unchanged.rows[0]).toEqual({ graph_revision: "0", count: "3" });

    const applied = (await executor.applyEdit(request)) as {
      current_revision: number;
      focus_shot_id: string;
      idempotent_replay: boolean;
    };
    expect(applied).toMatchObject({
      current_revision: 1,
      focus_shot_id: graph.shotId,
      idempotent_replay: false,
    });
    expect(notifications).toEqual([{ videoProjectId: scope.projectId, currentRevision: 1, focusShotId: graph.shotId }]);
    const stableShot = await pool.query(`SELECT 1 FROM video_graph_nodes WHERE id = $1`, [graph.shotId]);
    expect(stableShot.rows).toHaveLength(1);
    const canonicalText = await pool.query<{ config: Record<string, unknown> }>(
      `SELECT config FROM video_graph_nodes WHERE id = $1`,
      [graph.textId],
    );
    expect(canonicalText.rows[0]?.config).toEqual({ prompt: "new" });

    const replay = (await executor.applyEdit(request)) as { current_revision: number; idempotent_replay: boolean };
    expect(replay).toMatchObject({ current_revision: 1, idempotent_replay: true });
    expect(notifications).toHaveLength(1);

    await expect(
      executor.applyEdit({ ...request, operations: [{ op: "delete_node", nodeId: graph.textId }] }),
    ).rejects.toMatchObject({ code: VIDEO_GRAPH_IDEMPOTENCY_CONFLICT_CODE });
    await expect(
      executor.applyEdit({
        ...request,
        clientMutationId: randomUUID(),
        operations: [{ op: "delete_node", nodeId: graph.textId }],
      }),
    ).rejects.toMatchObject({ code: VIDEO_GRAPH_CONFLICT_CODE, currentRevision: 1 });
  });

  test("deleting a node cancels only its in-flight jobs and marks an existing export stale", async () => {
    pool = await getTestPool();
    const scope = await seedScope(pool);
    const graph = await seedGraph(pool, scope.projectId);
    const runningJobId = randomUUID();
    const completedJobId = randomUUID();
    await pool.query(
      `INSERT INTO video_generation_jobs (id, video_project_id, node_id, job_type, status)
       VALUES ($1, $3, $4, 'video', 'running'), ($2, $3, $4, 'video', 'completed')`,
      [runningJobId, completedJobId, scope.projectId, graph.shotId],
    );
    const exportId = randomUUID();
    await pool.query(
      `INSERT INTO video_assets (id, video_project_id, kind, storage_path, mime_type, size_bytes)
       VALUES ($1, $2, 'final_export', $3, 'video/mp4', 1)`,
      [exportId, scope.projectId, `exports/${exportId}.mp4`],
    );
    await pool.query(`UPDATE video_projects SET final_export_asset_id = $1 WHERE id = $2`, [exportId, scope.projectId]);

    const executor = createDbVideoStudioToolExecutor({ pool, taskId: scope.taskId });
    await executor.applyEdit({
      videoProjectId: scope.projectId,
      baseRevision: 0,
      clientMutationId: randomUUID(),
      operations: [{ op: "delete_node", nodeId: graph.shotId }],
    });

    const jobs = await pool.query<{ id: string; status: string }>(
      `SELECT id, status FROM video_generation_jobs WHERE id = ANY($1::uuid[]) ORDER BY id`,
      [[runningJobId, completedJobId]],
    );
    expect(new Map(jobs.rows.map((row) => [row.id, row.status]))).toEqual(
      new Map([
        [runningJobId, "cancelled"],
        [completedJobId, "completed"],
      ]),
    );
    const project = await pool.query<{ export_stale: boolean; graph_revision: string }>(
      `SELECT export_stale, graph_revision::text FROM video_projects WHERE id = $1`,
      [scope.projectId],
    );
    expect(project.rows[0]).toEqual({ export_stale: true, graph_revision: "1" });
  });

  test("legacy save tool initializes an empty project but refuses to replace an existing graph", async () => {
    pool = await getTestPool();
    const scope = await seedScope(pool);
    const executor = createDbVideoStudioToolExecutor({ pool, taskId: scope.taskId });
    const mutationId = randomUUID();
    const request = {
      videoProjectId: scope.projectId,
      baseRevision: 0,
      clientMutationId: mutationId,
      shots: [{ prompt: "short product reveal", seconds: 4 }],
    };
    const saved = (await executor.saveComposition(request)) as {
      current_revision: number;
      node_count: number;
      focus_shot_id: string;
    };
    expect(saved.current_revision).toBe(1);
    expect(saved.node_count).toBeGreaterThan(0);
    expect(saved.focus_shot_id).toBeTruthy();

    const replay = (await executor.saveComposition(request)) as {
      current_revision: number;
      node_count: number;
      focus_shot_id: string;
    };
    expect(replay).toEqual(saved);

    await expect(
      executor.saveComposition({
        videoProjectId: scope.projectId,
        baseRevision: 1,
        clientMutationId: randomUUID(),
        shots: [{ prompt: "replacement" }],
      }),
    ).rejects.toThrow("only initializes an empty project");
  });
});
