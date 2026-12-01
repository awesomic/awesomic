/**
 * Integration tests for the Video Studio CRUD + graph-save routes. Real-DB
 * scoped: the graph-save diff/upsert transaction (job/asset preservation on
 * autosave) is the behaviour a mock pool would not exercise.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { AuthContext } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { drainVideoStorageCleanup } from "@/video-studio/video-storage-cleanup.ts";
import { getTestPool, isDbReachable, type PgPool, teardownPool } from "../../../__tests__/setup.ts";
import { createVideoStudioRoutes } from "../video-studio.ts";

const DB_AVAILABLE = await isDbReachable();

function uuid(): string {
  return crypto.randomUUID();
}

type RouteHandler = (req: Request, ctx: AuthContext) => Promise<Response>;
function mount(handler: RouteHandler, ctx: AuthContext): (req: Request) => Promise<Response> {
  return withErrorHandler((req: Request) => handler(req, ctx));
}

describe.skipIf(!DB_AVAILABLE)("Video Studio routes — CRUD + graph", () => {
  let pool: PgPool;
  let routes: ReturnType<typeof createVideoStudioRoutes>;
  let strictSaveVideoProjectGraph: ReturnType<typeof createVideoStudioRoutes>["saveVideoProjectGraph"];
  let teamId: string;
  let otherTeamId: string;
  let userId: string;
  let auth: AuthContext;

  beforeAll(async () => {
    pool = await getTestPool();
    routes = createVideoStudioRoutes(pool as never);
    strictSaveVideoProjectGraph = routes.saveVideoProjectGraph;
    routes = {
      ...routes,
      // Existing behavioral tests predate the revision wire fields. Feed each
      // through the real strict route with the authoritative revision so they
      // continue to test graph semantics; dedicated tests below pin missing,
      // stale, and idempotent request behavior explicitly.
      saveVideoProjectGraph: async (request, context) => {
        const body = (await request.json()) as Record<string, unknown>;
        if (body.base_revision === undefined && body.baseRevision === undefined) {
          const projectId = new URL(request.url).pathname.split("/")[2];
          if (!projectId) throw new Error("test graph request is missing a project id");
          const current = await pool.query<{ graph_revision: string }>(
            `SELECT graph_revision::text FROM video_projects WHERE id = $1`,
            [projectId],
          );
          body.base_revision = Number(current.rows[0]?.graph_revision ?? 0);
          body.client_mutation_id = uuid();
        }
        return strictSaveVideoProjectGraph(
          new Request(request.url, {
            method: request.method,
            headers: request.headers,
            body: JSON.stringify(body),
          }),
          context,
        );
      },
    };
    const u = await pool.query<{ id: string }>(
      `INSERT INTO users (email, password_hash)
       VALUES ('vs-' || gen_random_uuid() || '@test.local', 'hash') RETURNING id`,
    );
    userId = u.rows[0]?.id as string;
    const t = await pool.query<{ id: string }>(
      `INSERT INTO teams (name, slug) VALUES ('vs', 'vs-' || gen_random_uuid()) RETURNING id`,
    );
    teamId = t.rows[0]?.id as string;
    const t2 = await pool.query<{ id: string }>(
      `INSERT INTO teams (name, slug) VALUES ('vs-o', 'vs-o-' || gen_random_uuid()) RETURNING id`,
    );
    otherTeamId = t2.rows[0]?.id as string;
    auth = {
      userId,
      email: "vs@test.local",
      name: "VS User",
      userRole: "user",
      sessionToken: "session-token",
      teamId,
      teamName: "vs",
      teamRole: "member",
    };
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM video_projects WHERE team_id = ANY($1)`, [[teamId, otherTeamId]]);
    await pool.query(`DELETE FROM video_storage_cleanup_jobs WHERE storage_path LIKE $1`, [
      `teams/${teamId}/video-projects/%`,
    ]);
    await pool.query(`DELETE FROM teams WHERE id = ANY($1)`, [[teamId, otherTeamId]]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await teardownPool();
  });

  function post(body: unknown): Request {
    return new Request("http://localhost/video-projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  function req(method: string, path: string, body?: unknown): Request {
    return new Request(`http://localhost${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function createProject(): Promise<string> {
    const res = await mount(routes.createVideoProject, auth)(post({ title: "My Video", platform: "tiktok" }));
    expect(res.status).toBe(201);
    const json = (await res.json()) as { video_project: { id: string } };
    return json.video_project.id;
  }

  async function graphCounts(projectId: string): Promise<{ nodes: number; edges: number; jobs: number }> {
    const [nodes, edges, jobs] = await Promise.all([
      pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM video_graph_nodes WHERE video_project_id = $1`,
        [projectId],
      ),
      pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM video_graph_edges WHERE video_project_id = $1`,
        [projectId],
      ),
      pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM video_generation_jobs WHERE video_project_id = $1`,
        [projectId],
      ),
    ]);
    return {
      nodes: Number(nodes.rows[0]?.count ?? 0),
      edges: Number(edges.rows[0]?.count ?? 0),
      jobs: Number(jobs.rows[0]?.count ?? 0),
    };
  }

  function firstRow<T>(rows: readonly T[], label: string): T {
    const row = rows[0];
    if (!row) throw new Error(`expected ${label} row`);
    return row;
  }

  test("creates a project and full-loads it", async () => {
    const res = await mount(
      routes.createVideoProject,
      auth,
    )(post({ title: "Reel One", platform: "instagram_reels", aspect_ratio: "9:16", duration_target_seconds: 20 }));
    expect(res.status).toBe(201);
    const created = (await res.json()) as { video_project: Record<string, unknown> };
    expect(created.video_project.team_id).toBe(teamId);
    expect(created.video_project.created_by).toBe(userId);
    expect(created.video_project.platform).toBe("instagram_reels");
    expect(created.video_project.status).toBe("draft");
    expect(created.video_project.graph_revision).toBe(0);

    const projectId = created.video_project.id as string;
    const loadRes = await mount(routes.getVideoProject, auth)(req("GET", `/video-projects/${projectId}`));
    expect(loadRes.status).toBe(200);
    const loaded = (await loadRes.json()) as {
      video_project: { id: string; graph_revision: number };
      nodes: unknown[];
      edges: unknown[];
      assets: unknown[];
      active_jobs: unknown[];
    };
    expect(loaded.video_project.id).toBe(projectId);
    expect(loaded.video_project.graph_revision).toBe(0);
    expect(loaded.nodes).toEqual([]);
    expect(loaded.edges).toEqual([]);
    expect(loaded.assets).toEqual([]);
    expect(loaded.active_jobs).toEqual([]);
  });

  test("lists only the caller's team projects", async () => {
    await createProject();
    const res = await mount(routes.listVideoProjects, auth)(req("GET", "/video-projects"));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { video_projects: { team_id: string }[] };
    expect(json.video_projects.length).toBeGreaterThan(0);
    expect(json.video_projects.every((p) => p.team_id === teamId)).toBe(true);
  });

  test("reuses one agent chat per project without leaking across projects", async () => {
    const [projectOne, projectTwo] = await Promise.all([createProject(), createProject()]);
    const open = (projectId: string) =>
      mount(routes.getOrCreateAgentTask, auth)(req("POST", `/video-projects/${projectId}/agent-task`));

    const [first, concurrentReopen] = await Promise.all([open(projectOne), open(projectOne)]);
    expect([first.status, concurrentReopen.status].sort()).toEqual([200, 201]);
    const firstBody = (await first.json()) as { task_id: string; created: boolean };
    const reopenBody = (await concurrentReopen.json()) as { task_id: string; created: boolean };
    expect(reopenBody.task_id).toBe(firstBody.task_id);
    expect([firstBody.created, reopenBody.created].filter(Boolean)).toHaveLength(1);

    const sessionId = uuid();
    await pool.query(`INSERT INTO agent_sessions (id, task_id, cwd_path) VALUES ($1, $2, '/tmp/video-project-chat')`, [
      sessionId,
      firstBody.task_id,
    ]);
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
       VALUES ($1, $2, 1, 'assistant', 'message', '{"text":"project one transcript"}'::jsonb)`,
      [uuid(), sessionId],
    );
    const reopenedAfterChat = await open(projectOne);
    const reopenedAfterChatBody = (await reopenedAfterChat.json()) as { task_id: string; created: boolean };
    expect(reopenedAfterChatBody).toEqual({ task_id: firstBody.task_id, created: false });
    const restoredTranscript = await pool.query<{ text: string }>(
      `SELECT m.content->>'text' AS text
         FROM agent_sessions s
         JOIN agent_messages m ON m.session_id = s.id
        WHERE s.task_id = $1`,
      [reopenedAfterChatBody.task_id],
    );
    expect(restoredTranscript.rows.map((row) => row.text)).toEqual(["project one transcript"]);

    const switched = await open(projectTwo);
    const switchedBody = (await switched.json()) as { task_id: string; created: boolean };
    expect(switchedBody.task_id).not.toBe(firstBody.task_id);
    expect(switchedBody.created).toBe(true);

    const bindings = await pool.query<{ video_project_id: string; task_id: string }>(
      `SELECT video_project_id, task_id
         FROM video_project_agent_tasks
        WHERE video_project_id = ANY($1::uuid[])
        ORDER BY video_project_id`,
      [[projectOne, projectTwo]],
    );
    expect(bindings.rows).toHaveLength(2);
    expect(new Set(bindings.rows.map((row) => row.task_id)).size).toBe(2);
    await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [[firstBody.task_id, switchedBody.task_id]]);
  });

  test("does not expose another team's project chat", async () => {
    const projectId = await createProject();
    const otherAuth = { ...auth, teamId: otherTeamId, teamName: "vs-o" };
    const response = await mount(
      routes.getOrCreateAgentTask,
      otherAuth,
    )(req("POST", `/video-projects/${projectId}/agent-task`));
    expect(response.status).toBe(404);
    const count = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM video_project_agent_tasks WHERE video_project_id = $1`,
      [projectId],
    );
    expect(count.rows[0]?.count).toBe("0");
  });

  test("adopts a pre-binding chat whose persisted context selected this project", async () => {
    const projectId = await createProject();
    const taskId = uuid();
    const sessionId = uuid();
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id)
       VALUES ($1, 'Existing native video chat', $2, $3, NULL)`,
      [taskId, teamId, userId],
    );
    await pool.query(`INSERT INTO agent_sessions (id, task_id, cwd_path) VALUES ($1, $2, '/tmp/legacy-video-chat')`, [
      sessionId,
      taskId,
    ]);
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
       VALUES ($1, $2, 1, 'user', 'message', $3::jsonb)`,
      [uuid(), sessionId, JSON.stringify({ text: "edit it", videoContext: { videoProjectId: projectId } })],
    );

    const response = await mount(
      routes.getOrCreateAgentTask,
      auth,
    )(req("POST", `/video-projects/${projectId}/agent-task`));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ task_id: taskId, created: false });
    await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
  });

  test("saves the graph then reloads it — nodes and edges round-trip", async () => {
    const projectId = await createProject();
    const textNodeId = uuid();
    const imageNodeId = uuid();
    const graph = {
      nodes: [
        { id: textNodeId, node_type: "text_input", position: { x: 0, y: 0 }, config: { prompt: "a red car" } },
        { id: imageNodeId, node_type: "image_generation", position: { x: 300, y: 0 }, config: { model: "x" } },
      ],
      edges: [
        {
          id: uuid(),
          source_node_id: textNodeId,
          source_handle: "out",
          target_node_id: imageNodeId,
          target_handle: "prompt",
        },
      ],
    };
    const saveRes = await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(req("PUT", `/video-projects/${projectId}/graph`, graph));
    expect(saveRes.status).toBe(200);
    const saved = (await saveRes.json()) as { node_count: number; edge_count: number };
    expect(saved.node_count).toBe(2);
    expect(saved.edge_count).toBe(1);

    const loadRes = await mount(routes.getVideoProject, auth)(req("GET", `/video-projects/${projectId}`));
    const loaded = (await loadRes.json()) as {
      nodes: { id: string; node_type: string; config: Record<string, unknown> }[];
      edges: { source_node_id: string; target_node_id: string }[];
    };
    expect(loaded.nodes).toHaveLength(2);
    expect(loaded.edges).toHaveLength(1);
    const textNode = loaded.nodes.find((n) => n.id === textNodeId);
    expect(textNode?.node_type).toBe("text_input");
    expect(textNode?.config.prompt).toBe("a red car");
    expect(loaded.edges[0]?.source_node_id).toBe(textNodeId);
    expect(loaded.edges[0]?.target_node_id).toBe(imageNodeId);
  });

  test("full graph save publishes video_graph_updated after the revision commits, echoing the saver's mutation id", async () => {
    const projectId = await createProject();
    const published: Array<{
      type: string;
      revision: number;
      visibleRevision: number;
      originClientMutationId: unknown;
      payloadKeys: string[];
    }> = [];
    const eventRoutes = createVideoStudioRoutes(pool, {
      publish: async (_id, event) => {
        const visible = await pool.query<{ graph_revision: string | number }>(
          `SELECT graph_revision FROM video_projects WHERE id = $1`,
          [projectId],
        );
        published.push({
          type: event.type,
          revision: Number(event.payload.current_revision),
          visibleRevision: Number(visible.rows[0]?.graph_revision),
          originClientMutationId: event.payload.origin_client_mutation_id,
          payloadKeys: Object.keys(event.payload).sort(),
        });
      },
      subscribe: async () => {},
      unsubscribe: async () => {},
      shutdown: async () => {},
    });
    const clientMutationId = uuid();
    const res = await mount(
      eventRoutes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [{ id: uuid(), node_type: "text_input", position: {}, config: {} }],
        edges: [],
        base_revision: 0,
        client_mutation_id: clientMutationId,
      }),
    );
    expect(res.status).toBe(200);
    // The saving client must be able to recognise its own echo instead of
    // treating it as a remote conflict.
    expect(published).toEqual([
      {
        type: "video_graph_updated",
        revision: 1,
        visibleRevision: 1,
        originClientMutationId: clientMutationId,
        payloadKeys: ["current_revision", "focus_shot_id", "origin_client_mutation_id", "video_project_id"],
      },
    ]);
  });

  test("clip swap publishes video_graph_updated with a null origin id so it stays a remote change", async () => {
    const projectId = await createProject();
    const published: Array<{ type: string; originClientMutationId: unknown }> = [];
    const eventRoutes = createVideoStudioRoutes(pool, {
      publish: async (_id, event) => {
        published.push({ type: event.type, originClientMutationId: event.payload.origin_client_mutation_id });
      },
      subscribe: async () => {},
      unsubscribe: async () => {},
      shutdown: async () => {},
    });
    const clipNodeId = uuid();
    const [clipA, clipB] = await seedTwoClips(projectId);
    const saveRes = await mount(
      eventRoutes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [
          {
            id: clipNodeId,
            node_type: "clip_sequence",
            position: {},
            config: { clipAssetIds: [clipA], clipsCurated: true },
          },
        ],
        edges: [],
        base_revision: 0,
        client_mutation_id: uuid(),
      }),
    );
    expect(saveRes.status).toBe(200);
    published.length = 0;

    const swapRes = await mount(
      eventRoutes.swapClip,
      auth,
    )(
      req("POST", `/video-projects/${projectId}/clip-sequence/${clipNodeId}/swap`, {
        old_asset_id: clipA,
        new_asset_id: clipB,
      }),
    );
    expect(swapRes.status).toBe(200);
    expect(published).toEqual([{ type: "video_graph_updated", originClientMutationId: null }]);
  });

  test("graph save requires revision fields, conflicts when stale, and replays the same mutation id", async () => {
    const projectId = await createProject();
    const graph = {
      nodes: [{ id: uuid(), node_type: "text_input", position: { x: 0, y: 0 }, config: {} }],
      edges: [],
    };
    const missing = await mount(
      strictSaveVideoProjectGraph,
      auth,
    )(req("PUT", `/video-projects/${projectId}/graph`, graph));
    expect(missing.status).toBe(400);

    const mutationId = uuid();
    const first = await mount(
      strictSaveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        ...graph,
        base_revision: 0,
        client_mutation_id: mutationId,
      }),
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ current_revision: 1, idempotent_replay: false });

    const replay = await mount(
      strictSaveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        ...graph,
        base_revision: 0,
        client_mutation_id: mutationId,
      }),
    );
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ current_revision: 1, idempotent_replay: true });

    const stale = await mount(
      strictSaveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        ...graph,
        base_revision: 0,
        client_mutation_id: uuid(),
      }),
    );
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "VIDEO_GRAPH_CONFLICT", current_revision: 1 });
  });

  test("a graph save removing a node drops only that node and its edges", async () => {
    const projectId = await createProject();
    const firstNode = uuid();
    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [{ id: firstNode, node_type: "text_input", position: {}, config: {} }],
        edges: [],
      }),
    );
    const secondNode = uuid();
    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [{ id: secondNode, node_type: "image_input", position: {}, config: {} }],
        edges: [],
      }),
    );
    const loadRes = await mount(routes.getVideoProject, auth)(req("GET", `/video-projects/${projectId}`));
    const loaded = (await loadRes.json()) as { nodes: { id: string }[] };
    expect(loaded.nodes).toHaveLength(1);
    expect(loaded.nodes[0]?.id).toBe(secondNode);
  });

  async function seedNodeArtifacts(projectId: string, nodeId: string): Promise<{ jobId: string; assetId: string }> {
    const job = await pool.query<{ id: string }>(
      `INSERT INTO video_generation_jobs (video_project_id, node_id, job_type, status, provider_job_id, attempts)
       VALUES ($1, $2, 'video', 'polling', 'prov-keep-1', 1) RETURNING id`,
      [projectId, nodeId],
    );
    const asset = await pool.query<{ id: string }>(
      `INSERT INTO video_assets (video_project_id, node_id, kind, storage_path, mime_type, size_bytes)
       VALUES ($1, $2, 'generated_clip', 'k/clip.mp4', 'video/mp4', 4096) RETURNING id`,
      [projectId, nodeId],
    );
    return { jobId: firstRow(job.rows, "job").id, assetId: firstRow(asset.rows, "asset").id };
  }

  test("autosave of a moved node preserves its in-flight job and asset", async () => {
    const projectId = await createProject();
    const nodeId = uuid();
    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [{ id: nodeId, node_type: "video_generation", position: { x: 0, y: 0 }, config: {} }],
        edges: [],
      }),
    );
    const { jobId, assetId } = await seedNodeArtifacts(projectId, nodeId);

    const saveRes = await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [{ id: nodeId, node_type: "video_generation", position: { x: 420, y: 90 }, config: {} }],
        edges: [],
      }),
    );
    expect(saveRes.status).toBe(200);

    const job = await pool.query<{ status: string; node_id: string | null }>(
      `SELECT status, node_id FROM video_generation_jobs WHERE id = $1`,
      [jobId],
    );
    expect(job.rows[0]?.status).toBe("polling");
    expect(job.rows[0]?.node_id).toBe(nodeId);
    const asset = await pool.query<{ node_id: string | null }>(`SELECT node_id FROM video_assets WHERE id = $1`, [
      assetId,
    ]);
    expect(asset.rows[0]?.node_id).toBe(nodeId);
  });

  test("deleting a node via autosave cancels its in-flight job, keeping the row", async () => {
    const projectId = await createProject();
    const nodeId = uuid();
    const sequenceId = uuid();
    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [
          { id: nodeId, node_type: "video_generation", position: {}, config: {} },
          { id: sequenceId, node_type: "clip_sequence", position: {}, config: { clipAssetIds: [] } },
        ],
        edges: [
          {
            source_node_id: nodeId,
            source_handle: "out",
            target_node_id: sequenceId,
            target_handle: "clip",
          },
        ],
      }),
    );
    const { jobId, assetId } = await seedNodeArtifacts(projectId, nodeId);
    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [
          { id: nodeId, node_type: "video_generation", position: {}, config: {} },
          {
            id: sequenceId,
            node_type: "clip_sequence",
            position: {},
            config: { clipAssetIds: [assetId], clipsCurated: true },
          },
        ],
        edges: [],
      }),
    );
    const final = await pool.query<{ id: string }>(
      `INSERT INTO video_assets (video_project_id, kind, storage_path, mime_type, size_bytes)
       VALUES ($1, 'final_export', 'k/delete-final.mp4', 'video/mp4', 1) RETURNING id`,
      [projectId],
    );
    await pool.query(`UPDATE video_projects SET final_export_asset_id = $2, export_stale = false WHERE id = $1`, [
      projectId,
      firstRow(final.rows, "final export").id,
    ]);

    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [
          {
            id: sequenceId,
            node_type: "clip_sequence",
            position: {},
            config: { clipAssetIds: [assetId], clipsCurated: true },
          },
        ],
        edges: [],
      }),
    );

    const job = await pool.query<{ status: string; node_id: string | null; provider_job_id: string }>(
      `SELECT status, node_id, provider_job_id FROM video_generation_jobs WHERE id = $1`,
      [jobId],
    );
    expect(job.rows).toHaveLength(1);
    expect(job.rows[0]?.status).toBe("cancelled");
    expect(job.rows[0]?.node_id).toBeNull();
    expect(job.rows[0]?.provider_job_id).toBe("prov-keep-1");
    const asset = await pool.query<{ node_id: string | null }>(`SELECT node_id FROM video_assets WHERE id = $1`, [
      assetId,
    ]);
    expect(asset.rows).toHaveLength(1);
    expect(asset.rows[0]?.node_id).toBeNull();
    expect((await loadClipSequenceConfig(projectId))?.clipAssetIds).toEqual([]);
    const project = await pool.query<{ export_stale: boolean }>(
      `SELECT export_stale FROM video_projects WHERE id = $1`,
      [projectId],
    );
    expect(project.rows[0]?.export_stale).toBe(true);
  });

  test("rejects a graph whose edges form a cycle", async () => {
    const projectId = await createProject();
    const a = uuid();
    const b = uuid();
    const res = await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [
          { id: a, node_type: "image_generation", position: {}, config: {} },
          { id: b, node_type: "image_generation", position: {}, config: {} },
        ],
        edges: [
          { source_node_id: a, source_handle: "out", target_node_id: b, target_handle: "reference" },
          { source_node_id: b, source_handle: "out", target_node_id: a, target_handle: "reference" },
        ],
      }),
    );
    expect(res.status).toBe(400);
    const json = (await res.json()) as { message?: string };
    expect(json.message).toContain("cycle");
  });

  test("rejects an edge joining incompatible handle types", async () => {
    const projectId = await createProject();
    const clip = uuid();
    const text = uuid();
    const res = await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [
          { id: clip, node_type: "clip_sequence", position: {}, config: {} },
          { id: text, node_type: "text_input", position: {}, config: {} },
        ],
        edges: [{ source_node_id: clip, source_handle: "out", target_node_id: text, target_handle: "in" }],
      }),
    );
    expect(res.status).toBe(400);
  });

  test("rejects a graph with more than one clip_sequence node", async () => {
    const projectId = await createProject();
    const res = await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [
          { id: uuid(), node_type: "clip_sequence", position: {}, config: {} },
          { id: uuid(), node_type: "clip_sequence", position: {}, config: {} },
        ],
        edges: [],
      }),
    );
    expect(res.status).toBe(400);
    const json = (await res.json()) as { message?: string };
    expect(json.message).toContain("at most one clip_sequence");
  });

  test("rejects a clip_sequence referencing an asset that is not a generated clip", async () => {
    const projectId = await createProject();
    const clipNodeId = uuid();
    const res = await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [{ id: clipNodeId, node_type: "clip_sequence", position: {}, config: { clipAssetIds: [uuid()] } }],
        edges: [],
      }),
    );
    expect(res.status).toBe(400);
    const json = (await res.json()) as { message?: string };
    expect(json.message).toContain("generated clip");
  });

  test("accepts a clip_sequence referencing a real generated clip in the project", async () => {
    const projectId = await createProject();
    const clipAsset = await pool.query<{ id: string }>(
      `INSERT INTO video_assets (video_project_id, kind, storage_path, mime_type, size_bytes)
       VALUES ($1, 'generated_clip', 'k/real.mp4', 'video/mp4', 8192) RETURNING id`,
      [projectId],
    );
    const clipAssetId = firstRow(clipAsset.rows, "clip asset").id;
    const clipNodeId = uuid();
    const res = await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [{ id: clipNodeId, node_type: "clip_sequence", position: {}, config: { clipAssetIds: [clipAssetId] } }],
        edges: [],
      }),
    );
    expect(res.status).toBe(200);
  });

  test("rejects a clip_sequence with two takes produced by the same video node", async () => {
    const projectId = await createProject();
    const shotId = uuid();
    const sequenceId = uuid();
    const initial = await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [
          { id: shotId, node_type: "video_generation", position: {}, config: { prompt: "safe test" } },
          { id: sequenceId, node_type: "clip_sequence", position: {}, config: { clipAssetIds: [] } },
        ],
        edges: [],
      }),
    );
    expect(initial.status).toBe(200);
    const clips = await pool.query<{ id: string }>(
      `INSERT INTO video_assets (video_project_id, node_id, kind, storage_path, mime_type, size_bytes)
       VALUES ($1, $2, 'generated_clip', 'k/take-a.mp4', 'video/mp4', 1),
              ($1, $2, 'generated_clip', 'k/take-b.mp4', 'video/mp4', 1)
       RETURNING id`,
      [projectId, shotId],
    );
    const res = await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [
          { id: shotId, node_type: "video_generation", position: {}, config: { prompt: "safe test" } },
          {
            id: sequenceId,
            node_type: "clip_sequence",
            position: {},
            config: { clipAssetIds: clips.rows.map((row) => row.id), clipsCurated: true },
          },
        ],
        edges: [],
      }),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).message).toContain("one take per video shot");
  });

  test("previews an AI storyboard composition without mutating graph or jobs", async () => {
    const projectId = await createProject();
    const before = await graphCounts(projectId);
    const res = await mount(
      routes.previewStoryboardComposition,
      auth,
    )(
      req("POST", `/video-projects/${projectId}/storyboard/preview`, {
        model: "bytedance/seedance-1-lite",
        shots: [
          {
            title: "Open",
            prompt: "A slow dolly over a polished product on a studio plinth.",
            first_keyframe_prompt: "Product hero frame, crisp label, softbox reflection.",
            reference_image_asset_ids: [uuid()],
          },
          {
            title: "Close",
            prompt: "Macro details reveal the material texture and logo emboss.",
            last_keyframe_prompt: "Final end card with the product centered.",
          },
        ],
      }),
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      composition: { nodes: unknown[]; edges: unknown[] };
      summary: {
        shot_count: number;
        node_count: number;
        edge_count: number;
        keyframe_count: number;
        reference_count: number;
        compatibility_notes: string[];
      };
      generation_node_ids: string[];
    };
    expect(json.summary).toMatchObject({
      shot_count: 2,
      node_count: 8,
      edge_count: 7,
      keyframe_count: 2,
      reference_count: 1,
    });
    expect(json.composition.nodes).toHaveLength(8);
    expect(json.composition.edges).toHaveLength(7);
    expect(json.generation_node_ids).toHaveLength(2);
    expect(Array.isArray(json.summary.compatibility_notes)).toBe(true);
    expect(await graphCounts(projectId)).toEqual(before);
  });

  test("drafts AI storyboard prompts without mutating graph or jobs", async () => {
    const projectId = await createProject();
    const before = await graphCounts(projectId);
    const draftRoutes = createVideoStudioRoutes(pool as never, undefined, {
      draftStoryboard: async (input) => {
        const model = input.defaultModel ?? "bytedance/seedance-2.0-fast";
        return {
          model,
          shots: [
            {
              title: "AI Hook",
              seconds: 3,
              prompt: `AI-authored hook for ${input.title}`,
              firstKeyframePrompt: "Opening generated by AI.",
              lastKeyframePrompt: "Ending generated by AI.",
              referencePrompt: "Reference generated by AI.",
              model,
            },
          ],
          note: "AI draft only. No video generation started.",
        };
      },
    });

    const res = await mount(
      draftRoutes.draftStoryboardComposition,
      auth,
    )(
      req("POST", `/video-projects/${projectId}/storyboard/draft`, {
        title: "Modern home build",
        objective: "Build a premium TikTok storyboard.",
        platform: "tiktok",
        duration_seconds: 15,
        shot_count: 5,
        default_model: "bytedance/seedance-2.0-fast",
        frame_mode: "keyframes_and_reference",
      }),
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      model: string;
      shots: Array<{
        title: string;
        seconds: number;
        prompt: string;
        first_keyframe_prompt: string;
        last_keyframe_prompt: string;
        reference_prompt: string;
      }>;
      note: string;
    };
    expect(json.model).toBe("bytedance/seedance-2.0-fast");
    expect(json.shots).toHaveLength(1);
    expect(json.shots[0]).toMatchObject({
      title: "AI Hook",
      seconds: 3,
      prompt: "AI-authored hook for Modern home build",
    });
    expect(json.note).toContain("No video generation");
    expect(await graphCounts(projectId)).toEqual(before);
  });

  test("applies an AI storyboard composition to the project graph without creating generation jobs", async () => {
    const projectId = await createProject();
    const staleNodeId = uuid();
    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [{ id: staleNodeId, node_type: "text_input", position: {}, config: { prompt: "replace me" } }],
        edges: [],
      }),
    );

    const res = await mount(
      routes.applyStoryboardComposition,
      auth,
    )(
      req("POST", `/video-projects/${projectId}/storyboard/apply`, {
        confirm_replace_graph: true,
        base_revision: 1,
        client_mutation_id: uuid(),
        model: "google/veo-3.1-lite",
        shots: [
          {
            title: "Scene 1",
            prompt: "A sweeping establishing shot of a city at sunrise.",
            first_keyframe_prompt: "Golden skyline at dawn.",
          },
          {
            title: "Scene 2",
            prompt: "The camera tracks into a bright workspace.",
            reference_image_asset_ids: [uuid(), uuid()],
          },
        ],
      }),
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      video_project_id: string;
      summary: { node_count: number; edge_count: number; keyframe_count: number; reference_count: number };
      generation_node_ids: string[];
      sequence_node_id: string;
      current_revision: number;
      note: string;
    };
    expect(json.video_project_id).toBe(projectId);
    expect(json.current_revision).toBe(2);
    expect(json.summary).toMatchObject({ node_count: 8, edge_count: 7, keyframe_count: 1, reference_count: 2 });
    expect(json.generation_node_ids).toHaveLength(2);
    expect(json.sequence_node_id).toMatch(/^[a-f0-9-]{36}$/);
    expect(json.note).toContain("does not start generation");

    const loaded = await mount(routes.getVideoProject, auth)(req("GET", `/video-projects/${projectId}`));
    const graph = (await loaded.json()) as {
      nodes: { id: string; node_type: string }[];
      edges: unknown[];
      active_jobs: unknown[];
    };
    expect(graph.nodes).toHaveLength(8);
    expect(graph.edges).toHaveLength(7);
    expect(graph.nodes.some((node) => node.id === staleNodeId)).toBe(false);
    expect(
      graph.nodes
        .filter((node) => node.node_type === "video_generation")
        .map((node) => node.id)
        .sort(),
    ).toEqual([...json.generation_node_ids].sort());
    expect(graph.nodes.some((node) => node.id === json.sequence_node_id && node.node_type === "clip_sequence")).toBe(
      true,
    );
    expect(graph.active_jobs).toEqual([]);
    expect((await graphCounts(projectId)).jobs).toBe(0);
  });

  test("rejects invalid AI storyboard payloads", async () => {
    const projectId = await createProject();
    const res = await mount(
      routes.previewStoryboardComposition,
      auth,
    )(
      req("POST", `/video-projects/${projectId}/storyboard/preview`, {
        shots: [{ prompt: "   " }],
      }),
    );
    expect(res.status).toBe(400);
    const json = (await res.json()) as { code?: string; message?: string };
    expect(json.code).toBe("VALIDATION_ERROR");
    expect(json.message).toContain("prompt");
  });

  test("requires explicit confirmation before applying an AI storyboard composition", async () => {
    const projectId = await createProject();
    const before = await graphCounts(projectId);
    const res = await mount(
      routes.applyStoryboardComposition,
      auth,
    )(
      req("POST", `/video-projects/${projectId}/storyboard/apply`, {
        shots: [{ prompt: "A single unconfirmed shot." }],
      }),
    );

    expect(res.status).toBe(400);
    expect(await graphCounts(projectId)).toEqual(before);
  });

  test("rejects an invalid platform with a 400", async () => {
    const res = await mount(routes.createVideoProject, auth)(post({ title: "Bad", platform: "myspace" }));
    expect(res.status).toBe(400);
    const json = (await res.json()) as { code?: string };
    expect(json.code).toBe("VALIDATION_ERROR");
  });

  test("rejects an edge that references a node absent from the posted graph", async () => {
    const projectId = await createProject();
    const lone = uuid();
    const res = await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [{ id: lone, node_type: "text_input", position: {}, config: {} }],
        edges: [{ source_node_id: lone, source_handle: "out", target_node_id: uuid(), target_handle: "in" }],
      }),
    );
    expect(res.status).toBe(400);
  });

  test("clip reorder persists — clip_sequence config.clipAssetIds order survives a reload", async () => {
    const projectId = await createProject();
    const clipNodeId = uuid();
    const { rows: clipRows } = await pool.query<{ id: string }>(
      `INSERT INTO video_assets (video_project_id, kind, storage_path, mime_type, size_bytes)
       VALUES ($1, 'generated_clip', 'k/a.mp4', 'video/mp4', 1024),
              ($1, 'generated_clip', 'k/b.mp4', 'video/mp4', 1024),
              ($1, 'generated_clip', 'k/c.mp4', 'video/mp4', 1024)
       RETURNING id`,
      [projectId],
    );
    const [clipA, clipB, clipC] = [
      firstRow(clipRows, "clip A").id,
      firstRow(clipRows.slice(1), "clip B").id,
      firstRow(clipRows.slice(2), "clip C").id,
    ];

    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [
          { id: clipNodeId, node_type: "clip_sequence", position: {}, config: { clipAssetIds: [clipA, clipB, clipC] } },
        ],
        edges: [],
      }),
    );

    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [
          { id: clipNodeId, node_type: "clip_sequence", position: {}, config: { clipAssetIds: [clipC, clipA, clipB] } },
        ],
        edges: [],
      }),
    );

    const loadRes = await mount(routes.getVideoProject, auth)(req("GET", `/video-projects/${projectId}`));
    const loaded = (await loadRes.json()) as { nodes: { node_type: string; config: Record<string, unknown> }[] };
    const clipNode = loaded.nodes.find((n) => n.node_type === "clip_sequence");
    expect(clipNode?.config.clipAssetIds).toEqual([clipC, clipA, clipB]);
  });

  async function seedTwoClips(projectId: string): Promise<[string, string]> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO video_assets (video_project_id, kind, storage_path, mime_type, size_bytes)
       VALUES ($1, 'generated_clip', 'k/empty-a.mp4', 'video/mp4', 1024),
              ($1, 'generated_clip', 'k/empty-b.mp4', 'video/mp4', 1024)
       RETURNING id`,
      [projectId],
    );
    return [firstRow(rows, "clip A").id, firstRow(rows.slice(1), "clip B").id];
  }

  async function loadClipSequenceConfig(projectId: string): Promise<Record<string, unknown> | undefined> {
    const loadRes = await mount(routes.getVideoProject, auth)(req("GET", `/video-projects/${projectId}`));
    const loaded = (await loadRes.json()) as { nodes: { node_type: string; config: Record<string, unknown> }[] };
    return loaded.nodes.find((n) => n.node_type === "clip_sequence")?.config;
  }

  test("clip swap advances the graph revision only when membership changes", async () => {
    const projectId = await createProject();
    const clipNodeId = uuid();
    const [clipA, clipB] = await seedTwoClips(projectId);
    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [
          {
            id: clipNodeId,
            node_type: "clip_sequence",
            position: {},
            config: { clipAssetIds: [clipA], clipsCurated: true },
          },
        ],
        edges: [],
      }),
    );

    const changed = await mount(
      routes.swapClip,
      auth,
    )(
      req("POST", `/video-projects/${projectId}/clip-sequence/${clipNodeId}/swap`, {
        old_asset_id: clipA,
        new_asset_id: clipB,
      }),
    );
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({ current_revision: 2, clip_asset_ids: [clipB] });

    const noOp = await mount(
      routes.swapClip,
      auth,
    )(
      req("POST", `/video-projects/${projectId}/clip-sequence/${clipNodeId}/swap`, {
        old_asset_id: clipB,
        new_asset_id: clipB,
      }),
    );
    expect(noOp.status).toBe(200);
    expect(await noOp.json()).toMatchObject({ current_revision: 2, clip_asset_ids: [clipB] });
  });

  test("graph save with a CURATED empty clip_sequence config removes the last clip (removal sticks)", async () => {
    const projectId = await createProject();
    const clipNodeId = uuid();
    const [clipA, clipB] = await seedTwoClips(projectId);

    // Stored membership starts non-empty.
    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [{ id: clipNodeId, node_type: "clip_sequence", position: {}, config: { clipAssetIds: [clipA, clipB] } }],
        edges: [],
      }),
    );

    // A CURATED empty posted config = the client deliberately removed every clip.
    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [
          {
            id: clipNodeId,
            node_type: "clip_sequence",
            position: {},
            config: { clipAssetIds: [], clipsCurated: true },
          },
        ],
        edges: [],
      }),
    );

    // Applied verbatim — the removal sticks instead of the stored list being restored.
    expect((await loadClipSequenceConfig(projectId))?.clipAssetIds).toEqual([]);
  });

  test("graph save with a NON-curated empty clip_sequence config preserves the stored membership", async () => {
    const projectId = await createProject();
    const clipNodeId = uuid();
    const [clipA, clipB] = await seedTwoClips(projectId);

    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [{ id: clipNodeId, node_type: "clip_sequence", position: {}, config: { clipAssetIds: [clipA, clipB] } }],
        edges: [],
      }),
    );

    // A NON-curated empty posted config = a stale full-graph autosave that predates
    // the worker's authoritative append. The stored membership must be preserved.
    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [{ id: clipNodeId, node_type: "clip_sequence", position: {}, config: { clipAssetIds: [] } }],
        edges: [],
      }),
    );

    expect((await loadClipSequenceConfig(projectId))?.clipAssetIds).toEqual([clipA, clipB]);
  });

  test("clip reorder marks an existing final export stale", async () => {
    const projectId = await createProject();
    const clipNodeId = uuid();
    const { rows: clipRows } = await pool.query<{ id: string }>(
      `INSERT INTO video_assets (video_project_id, kind, storage_path, mime_type, size_bytes)
       VALUES ($1, 'generated_clip', 'k/stale-a.mp4', 'video/mp4', 1024),
              ($1, 'generated_clip', 'k/stale-b.mp4', 'video/mp4', 1024)
       RETURNING id`,
      [projectId],
    );
    const [clipA, clipB] = [clipRows[0]?.id, clipRows[1]?.id];
    if (!clipA || !clipB) throw new Error("expected generated clips");
    const finalAsset = await pool.query<{ id: string }>(
      `INSERT INTO video_assets (video_project_id, kind, storage_path, mime_type, size_bytes)
       VALUES ($1, 'final_export', 'k/final-stale.mp4', 'video/mp4', 4096) RETURNING id`,
      [projectId],
    );
    const finalAssetId = finalAsset.rows[0]?.id;
    if (!finalAssetId) throw new Error("expected final export asset");
    await pool.query(`UPDATE video_projects SET final_export_asset_id = $2, export_stale = false WHERE id = $1`, [
      projectId,
      finalAssetId,
    ]);

    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [{ id: clipNodeId, node_type: "clip_sequence", position: {}, config: { clipAssetIds: [clipA, clipB] } }],
        edges: [],
      }),
    );
    await pool.query(`UPDATE video_projects SET export_stale = false WHERE id = $1`, [projectId]);

    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [{ id: clipNodeId, node_type: "clip_sequence", position: {}, config: { clipAssetIds: [clipB, clipA] } }],
        edges: [],
      }),
    );

    const project = await pool.query<{ export_stale: boolean }>(
      `SELECT export_stale FROM video_projects WHERE id = $1`,
      [projectId],
    );
    expect(project.rows[0]?.export_stale).toBe(true);
  });

  test("updates project settings", async () => {
    const projectId = await createProject();
    const res = await mount(
      routes.updateVideoProject,
      auth,
    )(req("PATCH", `/video-projects/${projectId}`, { title: "Renamed", duration_target_seconds: 30 }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { video_project: { title: string; duration_target_seconds: number } };
    expect(json.video_project.title).toBe("Renamed");
    expect(json.video_project.duration_target_seconds).toBe(30);
  });

  test("persists and full-loads durable project video model exclusions", async () => {
    const created = await mount(
      routes.createVideoProject,
      auth,
    )(post({ title: "No Seedance", excluded_video_models: ["bytedance/seedance-2.0-fast"] }));
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      video_project: { id: string; excluded_video_models: string[] };
    };
    expect(createdJson.video_project.excluded_video_models).toEqual(["bytedance/seedance-2.0-fast"]);

    const updated = await mount(
      routes.updateVideoProject,
      auth,
    )(
      req("PATCH", `/video-projects/${createdJson.video_project.id}`, {
        excluded_video_models: ["bytedance/seedance-2.0", "bytedance/seedance-2.0-fast"],
      }),
    );
    expect(updated.status).toBe(200);
    expect((await updated.json()).video_project.excluded_video_models).toEqual([
      "bytedance/seedance-2.0",
      "bytedance/seedance-2.0-fast",
    ]);

    const loaded = await mount(
      routes.getVideoProject,
      auth,
    )(req("GET", `/video-projects/${createdJson.video_project.id}`));
    expect((await loaded.json()).video_project.excluded_video_models).toEqual([
      "bytedance/seedance-2.0",
      "bytedance/seedance-2.0-fast",
    ]);
  });

  test("rejects malformed or duplicate video model exclusions", async () => {
    for (const excluded_video_models of [
      "bytedance/seedance-2.0",
      [""],
      ["bytedance/seedance-2.0", "bytedance/seedance-2.0"],
    ]) {
      const res = await mount(routes.createVideoProject, auth)(post({ excluded_video_models }));
      expect(res.status).toBe(400);
    }
  });

  test("manual generation rejects an excluded video model before queueing", async () => {
    const projectId = await createProject();
    const nodeId = uuid();
    await pool.query(
      `UPDATE video_projects SET excluded_video_models = ARRAY['google/veo-3.1-lite']::text[] WHERE id = $1`,
      [projectId],
    );
    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [
          {
            id: nodeId,
            node_type: "video_generation",
            position: { x: 0, y: 0 },
            config: { prompt: "Moving water", model: "google/veo-3.1-lite", seconds: 4 },
          },
        ],
        edges: [],
      }),
    );

    const response = await mount(
      routes.generateNode,
      auth,
    )(req("POST", `/video-projects/${projectId}/nodes/${nodeId}/generate`));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "VIDEO_MODEL_EXCLUDED" });
    const jobs = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM video_generation_jobs WHERE video_project_id = $1`,
      [projectId],
    );
    expect(jobs.rows[0]?.count).toBe("0");
  });

  test("changing aspect ratio marks an existing final export stale", async () => {
    const projectId = await createProject();
    await pool.query(
      `INSERT INTO video_assets (video_project_id, kind, storage_path, mime_type, size_bytes)
       VALUES ($1, 'final_export', 'k/aspect-final.mp4', 'video/mp4', 1)`,
      [projectId],
    );
    const res = await mount(
      routes.updateVideoProject,
      auth,
    )(req("PATCH", `/video-projects/${projectId}`, { aspect_ratio: "16:9" }));
    expect(res.status).toBe(200);
    expect((await res.json()).video_project).toMatchObject({ aspect_ratio: "16:9", export_stale: true });
  });

  test("deletes a project — cancels in-flight jobs, then cascades drop its graph", async () => {
    const projectId = await createProject();
    const deletedKeys: string[] = [];
    const storagePaths = [
      `teams/${teamId}/video-projects/${projectId}/assets/one.mp4`,
      `teams/${teamId}/video-projects/${projectId}/assets/two.png`,
    ];
    const storageDriver: StorageDriver = {
      kind: "local",
      put: async () => ({ etag: "unused" }),
      getStream: async () => new Response().body as ReadableStream,
      head: async () => null,
      delete: async (key) => {
        if (!storagePaths.includes(key)) throw new Error("cleanup row belongs to another test");
        deletedKeys.push(key);
      },
      copy: async () => {},
    };
    const cleanupRoutes = createVideoStudioRoutes(pool as never, undefined, { storageDriver });
    const nodeId = uuid();
    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [{ id: nodeId, node_type: "video_generation", position: {}, config: {} }],
        edges: [],
      }),
    );
    const job = await pool.query<{ id: string }>(
      `INSERT INTO video_generation_jobs (video_project_id, node_id, job_type, status)
       VALUES ($1, $2, 'video', 'running') RETURNING id`,
      [projectId, nodeId],
    );
    const jobId = firstRow(job.rows, "job").id;
    await pool.query(
      `INSERT INTO video_assets (video_project_id, node_id, kind, storage_path, mime_type, size_bytes)
       VALUES ($1, $2, 'generated_clip', $3, 'video/mp4', 10),
              ($1, $2, 'generated_image', $4, 'image/png', 10)`,
      [projectId, nodeId, ...storagePaths],
    );

    const statusBeforeDelete = await pool.query<{ status: string }>(
      `SELECT status FROM video_generation_jobs WHERE id = $1`,
      [jobId],
    );
    expect(statusBeforeDelete.rows[0]?.status).toBe("running");
    const chat = await mount(routes.getOrCreateAgentTask, auth)(req("POST", `/video-projects/${projectId}/agent-task`));
    const chatTaskId = ((await chat.json()) as { task_id: string }).task_id;

    const delRes = await mount(cleanupRoutes.deleteVideoProject, auth)(req("DELETE", `/video-projects/${projectId}`));
    expect(delRes.status).toBe(204);
    const nodeRows = await pool.query(`SELECT id FROM video_graph_nodes WHERE video_project_id = $1`, [projectId]);
    expect(nodeRows.rows).toHaveLength(0);
    const taskRows = await pool.query(`SELECT id FROM tasks WHERE id = $1`, [chatTaskId]);
    expect(taskRows.rows).toHaveLength(0);
    const cleanupRows = await pool.query<{ storage_path: string }>(
      `SELECT storage_path FROM video_storage_cleanup_jobs WHERE storage_path = ANY($1::text[])`,
      [storagePaths],
    );
    const durableOrDeleted = [
      ...deletedKeys.filter((key) => storagePaths.includes(key)),
      ...cleanupRows.rows.map((row) => row.storage_path),
    ];
    expect(durableOrDeleted.sort()).toEqual(storagePaths.sort());
    await pool.query(`DELETE FROM video_storage_cleanup_jobs WHERE storage_path = ANY($1::text[])`, [storagePaths]);
  });

  test("project deletion keeps failed object cleanup durable for worker retry", async () => {
    const projectId = await createProject();
    const storagePath = `teams/${teamId}/video-projects/${projectId}/assets/retry.mp4`;
    await pool.query(
      `INSERT INTO video_assets (video_project_id, kind, storage_path, mime_type, size_bytes)
       VALUES ($1, 'generated_clip', $2, 'video/mp4', 10)`,
      [projectId, storagePath],
    );
    const failingStorage: StorageDriver = {
      kind: "local",
      put: async () => ({ etag: "unused" }),
      getStream: async () => new Response().body as ReadableStream,
      head: async () => null,
      delete: async () => {
        throw new Error("temporary storage outage");
      },
      copy: async () => {},
    };
    const cleanupRoutes = createVideoStudioRoutes(pool as never, undefined, { storageDriver: failingStorage });

    const deleted = await mount(cleanupRoutes.deleteVideoProject, auth)(req("DELETE", `/video-projects/${projectId}`));
    expect(deleted.status).toBe(204);
    let cleanup = await pool.query<{ last_error: string | null; attempts: number }>(
      `SELECT last_error, attempts FROM video_storage_cleanup_jobs WHERE storage_path = $1`,
      [storagePath],
    );
    if (cleanup.rows[0]?.attempts === 0) {
      await pool.query(
        `UPDATE video_storage_cleanup_jobs
            SET next_attempt_at = '-infinity'::timestamptz,
                lease_expires_at = NULL
          WHERE storage_path = $1`,
        [storagePath],
      );
      await drainVideoStorageCleanup({ pool, driver: failingStorage, limit: 1 });
      cleanup = await pool.query<{ last_error: string | null; attempts: number }>(
        `SELECT last_error, attempts FROM video_storage_cleanup_jobs WHERE storage_path = $1`,
        [storagePath],
      );
    }
    expect(cleanup.rows[0]?.attempts).toBe(1);
    expect(cleanup.rows[0]?.last_error).toContain("temporary storage outage");
    await pool.query(`DELETE FROM video_storage_cleanup_jobs WHERE storage_path = $1`, [storagePath]);
  });

  test("streaming an image upload enqueues its blob for cleanup (orphan-safe)", async () => {
    const projectId = await createProject();
    const uploadStorage: StorageDriver = {
      kind: "local",
      put: async () => ({ etag: "etag-stream" }),
      getStream: async () => new Response().body as ReadableStream,
      head: async () => null,
      delete: async () => {},
      copy: async () => {},
    };
    const uploadRoutes = createVideoStudioRoutes(pool as never, undefined, { storageDriver: uploadStorage });
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]);

    const init = await mount(
      uploadRoutes.imageUploadInit,
      auth,
    )(
      req("POST", `/video-projects/${projectId}/images/upload-init`, {
        mime_type: "image/png",
        size_bytes: pngBytes.byteLength,
        file_name: "hero.png",
      }),
    );
    expect(init.status).toBe(201);
    const initBody = (await init.json()) as { upload_id: string; put_url: string };

    // put_url carries the `/api` mount prefix the API router strips in prod; the
    // test mounts the handler directly, so drop it (the anchored idPattern needs
    // a bare `/video-projects/...` path).
    const streamPath = initBody.put_url.replace(/^\/api/, "");
    const streamRes = await mount(
      uploadRoutes.imageStreamUpload,
      auth,
    )(
      new Request(`http://localhost${streamPath}`, {
        method: "PUT",
        headers: { "Content-Type": "image/png", "Content-Length": String(pngBytes.byteLength) },
        body: pngBytes,
      }),
    );
    expect(streamRes.status).toBe(200);

    const cleanup = await pool.query<{ storage_path: string }>(
      `SELECT storage_path FROM video_storage_cleanup_jobs WHERE storage_path LIKE $1`,
      [`%/${initBody.upload_id}%`],
    );
    expect(cleanup.rows).toHaveLength(1);
    await pool.query(`DELETE FROM video_storage_cleanup_jobs WHERE storage_path = ANY($1::text[])`, [
      cleanup.rows.map((r) => r.storage_path),
    ]);
  });

  test("cross-team access to a project collapses to 404", async () => {
    const projectId = await createProject();
    const otherAuth: AuthContext = { ...auth, teamId: otherTeamId };
    const res = await mount(routes.getVideoProject, otherAuth)(req("GET", `/video-projects/${projectId}`));
    expect(res.status).toBe(404);
  });

  test("rejects an invalid aspect_ratio with a 400", async () => {
    const res = await mount(routes.createVideoProject, auth)(post({ title: "AR", aspect_ratio: "21:9" }));
    expect(res.status).toBe(400);
    expect((await res.json()).message).toContain("aspect_ratio");
  });

  test("rejects a non-integer / out-of-range duration with a 400", async () => {
    const res = await mount(routes.createVideoProject, auth)(post({ title: "Dur", duration_target_seconds: 9999 }));
    expect(res.status).toBe(400);
    expect((await res.json()).message).toContain("duration_target_seconds");
  });

  test("rejects a non-string objective with a 400", async () => {
    const res = await mount(routes.createVideoProject, auth)(post({ title: "Obj", objective: 42 }));
    expect(res.status).toBe(400);
    expect((await res.json()).message).toContain("objective");
  });

  test("rejects an over-long brand_notes with a 400", async () => {
    const res = await mount(routes.createVideoProject, auth)(post({ title: "Notes", brand_notes: "x".repeat(4001) }));
    expect(res.status).toBe(400);
    expect((await res.json()).message).toContain("brand_notes");
  });

  async function saveGraphExpectingError(projectId: string, graph: unknown): Promise<{ status: number; msg: string }> {
    const res = await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(req("PUT", `/video-projects/${projectId}/graph`, graph));
    const json = (await res.json().catch(() => ({}))) as { message?: string };
    return { status: res.status, msg: json.message ?? "" };
  }

  test("rejects a non-array nodes / edges payload", async () => {
    const projectId = await createProject();
    expect((await saveGraphExpectingError(projectId, { nodes: "x", edges: [] })).msg).toContain(
      "nodes must be an array",
    );
    expect((await saveGraphExpectingError(projectId, { nodes: [], edges: 7 })).msg).toContain("edges must be an array");
  });

  test("rejects a node that is not an object", async () => {
    const projectId = await createProject();
    const { status, msg } = await saveGraphExpectingError(projectId, { nodes: ["nope"], edges: [] });
    expect(status).toBe(400);
    expect(msg).toContain("nodes[0] must be an object");
  });

  test("rejects a node with a non-UUID id", async () => {
    const projectId = await createProject();
    const { msg } = await saveGraphExpectingError(projectId, {
      nodes: [{ id: "not-a-uuid", node_type: "text_input", position: {}, config: {} }],
      edges: [],
    });
    expect(msg).toContain("nodes[0].id must be a UUID");
  });

  test("rejects a node with an unknown node_type", async () => {
    const projectId = await createProject();
    const { msg } = await saveGraphExpectingError(projectId, {
      nodes: [{ id: uuid(), node_type: "wormhole", position: {}, config: {} }],
      edges: [],
    });
    expect(msg).toContain("node_type must be one of");
  });

  test("rejects a node whose position / config is not an object", async () => {
    const projectId = await createProject();
    const badPosition = await saveGraphExpectingError(projectId, {
      nodes: [{ id: uuid(), node_type: "text_input", position: "x", config: {} }],
      edges: [],
    });
    expect(badPosition.msg).toContain("position must be an object");
    const badConfig = await saveGraphExpectingError(projectId, {
      nodes: [{ id: uuid(), node_type: "text_input", position: {}, config: 5 }],
      edges: [],
    });
    expect(badConfig.msg).toContain("config must be an object");
    for (const invalid of [null, []]) {
      const arrayOrNullPosition = await saveGraphExpectingError(projectId, {
        nodes: [{ id: uuid(), node_type: "text_input", position: invalid, config: {} }],
        edges: [],
      });
      expect(arrayOrNullPosition.msg).toContain("position must be an object");
      const arrayOrNullConfig = await saveGraphExpectingError(projectId, {
        nodes: [{ id: uuid(), node_type: "text_input", position: {}, config: invalid }],
        edges: [],
      });
      expect(arrayOrNullConfig.msg).toContain("config must be an object");
    }
    const badNestedNumber = await saveGraphExpectingError(projectId, {
      nodes: [{ id: uuid(), node_type: "text_input", position: { x: "0", y: 0 }, config: {} }],
      edges: [],
    });
    expect(badNestedNumber.msg).toContain("position.x must be a finite number");
  });

  test("rejects an edge that is not an object", async () => {
    const projectId = await createProject();
    const { msg } = await saveGraphExpectingError(projectId, {
      nodes: [{ id: uuid(), node_type: "text_input", position: {}, config: {} }],
      edges: ["bad"],
    });
    expect(msg).toContain("edges[0] must be an object");
  });

  test("rejects an edge with a missing handle field", async () => {
    const projectId = await createProject();
    const n = uuid();
    const { msg } = await saveGraphExpectingError(projectId, {
      nodes: [{ id: n, node_type: "text_input", position: {}, config: {} }],
      edges: [{ source_node_id: n, source_handle: "", target_node_id: n, target_handle: "in" }],
    });
    expect(msg).toContain("source_handle must be a non-empty string");
  });

  test("rejects an edge whose node references are not UUIDs", async () => {
    const projectId = await createProject();
    const { msg } = await saveGraphExpectingError(projectId, {
      nodes: [{ id: uuid(), node_type: "text_input", position: {}, config: {} }],
      edges: [{ source_node_id: "x", source_handle: "out", target_node_id: "y", target_handle: "in" }],
    });
    expect(msg).toContain("node references must be UUIDs");
  });

  test("rejects an edge connecting a node to itself", async () => {
    const projectId = await createProject();
    const n = uuid();
    const { msg } = await saveGraphExpectingError(projectId, {
      nodes: [{ id: n, node_type: "image_generation", position: {}, config: {} }],
      edges: [{ source_node_id: n, source_handle: "out", target_node_id: n, target_handle: "prompt" }],
    });
    expect(msg).toContain("connects a node to itself");
  });

  test("rejects an edge joining a real output to an incompatible input", async () => {
    const projectId = await createProject();
    const img = uuid();
    const seq = uuid();
    const { status, msg } = await saveGraphExpectingError(projectId, {
      nodes: [
        { id: img, node_type: "image_generation", position: {}, config: {} },
        { id: seq, node_type: "clip_sequence", position: {}, config: {} },
      ],
      edges: [{ source_node_id: img, source_handle: "out", target_node_id: seq, target_handle: "clip" }],
    });
    expect(status).toBe(400);
    expect(msg).toContain("joins incompatible handles");
  });

  test("rejects duplicate singleton inputs", async () => {
    const projectId = await createProject();
    const imageA = uuid();
    const imageB = uuid();
    const shot = uuid();
    const { status, msg } = await saveGraphExpectingError(projectId, {
      nodes: [
        { id: imageA, node_type: "image_input", position: {}, config: {} },
        { id: imageB, node_type: "image_input", position: {}, config: {} },
        { id: shot, node_type: "video_generation", position: {}, config: {} },
      ],
      edges: [
        { source_node_id: imageA, source_handle: "out", target_node_id: shot, target_handle: "first_frame" },
        { source_node_id: imageB, source_handle: "out", target_node_id: shot, target_handle: "first_frame" },
      ],
    });
    expect(status).toBe(400);
    expect(msg).toContain("multiple incoming edges");
  });

  test("allows multiple reference inputs", async () => {
    const projectId = await createProject();
    const imageA = uuid();
    const imageB = uuid();
    const shot = uuid();
    const { status } = await saveGraphExpectingError(projectId, {
      nodes: [
        { id: imageA, node_type: "image_input", position: {}, config: {} },
        { id: imageB, node_type: "image_input", position: {}, config: {} },
        { id: shot, node_type: "video_generation", position: {}, config: {} },
      ],
      edges: [
        { source_node_id: imageA, source_handle: "out", target_node_id: shot, target_handle: "reference" },
        { source_node_id: imageB, source_handle: "out", target_node_id: shot, target_handle: "reference" },
      ],
    });
    expect(status).toBe(200);
  });

  test("rejects an edge whose source node type has no output", async () => {
    const projectId = await createProject();
    const seq = uuid();
    const img = uuid();
    const { msg } = await saveGraphExpectingError(projectId, {
      nodes: [
        { id: seq, node_type: "clip_sequence", position: {}, config: {} },
        { id: img, node_type: "image_generation", position: {}, config: {} },
      ],
      edges: [{ source_node_id: seq, source_handle: "out", target_node_id: img, target_handle: "prompt" }],
    });
    expect(msg).toContain("has no output");
  });

  test("rejects a clip_sequence config.clipAssetIds that is not an array", async () => {
    const projectId = await createProject();
    const { msg } = await saveGraphExpectingError(projectId, {
      nodes: [{ id: uuid(), node_type: "clip_sequence", position: {}, config: { clipAssetIds: "x" } }],
      edges: [],
    });
    expect(msg).toContain("clipAssetIds must be an array");
  });

  test("rejects a clip_sequence config.clipAssetIds entry that is not a UUID", async () => {
    const projectId = await createProject();
    const { msg } = await saveGraphExpectingError(projectId, {
      nodes: [{ id: uuid(), node_type: "clip_sequence", position: {}, config: { clipAssetIds: ["nope"] } }],
      edges: [],
    });
    expect(msg).toContain("clipAssetIds entries must be UUIDs");
  });

  test("rejects a graph posted with duplicate node ids", async () => {
    const projectId = await createProject();
    const dup = uuid();
    const { msg } = await saveGraphExpectingError(projectId, {
      nodes: [
        { id: dup, node_type: "text_input", position: {}, config: {} },
        { id: dup, node_type: "text_input", position: {}, config: {} },
      ],
      edges: [],
    });
    expect(msg).toContain("duplicate ids");
  });

  test("a graph save removing an edge deletes only the vanished wire", async () => {
    const projectId = await createProject();
    const a = uuid();
    const b = uuid();
    const c = uuid();
    const nodes = [
      { id: a, node_type: "text_input", position: {}, config: {} },
      { id: b, node_type: "image_generation", position: {}, config: {} },
      { id: c, node_type: "video_generation", position: {}, config: {} },
    ];
    const edgeAB = { source_node_id: a, source_handle: "out", target_node_id: b, target_handle: "prompt" };
    const edgeAC = { source_node_id: a, source_handle: "out", target_node_id: c, target_handle: "prompt" };
    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(req("PUT", `/video-projects/${projectId}/graph`, { nodes, edges: [edgeAB, edgeAC] }));
    const res = await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(req("PUT", `/video-projects/${projectId}/graph`, { nodes, edges: [edgeAB] }));
    expect(res.status).toBe(200);
    const loaded = (await (
      await mount(routes.getVideoProject, auth)(req("GET", `/video-projects/${projectId}`))
    ).json()) as { edges: { target_node_id: string }[] };
    expect(loaded.edges).toHaveLength(1);
    expect(loaded.edges[0]?.target_node_id).toBe(b);
  });

  test("a graph save rolls back when an edge insert violates the UNIQUE wire constraint", async () => {
    const projectId = await createProject();
    const a = uuid();
    const b = uuid();
    const edge = { source_node_id: a, source_handle: "out", target_node_id: b, target_handle: "prompt" };
    const res = await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [
          { id: a, node_type: "text_input", position: {}, config: {} },
          { id: b, node_type: "image_generation", position: {}, config: {} },
        ],
        edges: [edge, edge],
      }),
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
    const nodeRows = await pool.query(`SELECT id FROM video_graph_nodes WHERE video_project_id = $1`, [projectId]);
    expect(nodeRows.rows).toHaveLength(0);
  });

  test("updates each settable project field individually", async () => {
    const projectId = await createProject();
    const fields: Array<[Record<string, unknown>, (p: Record<string, unknown>) => void]> = [
      [{ platform: "youtube_preroll" }, (p) => expect(p.platform).toBe("youtube_preroll")],
      [{ aspect_ratio: "1:1" }, (p) => expect(p.aspect_ratio).toBe("1:1")],
      [{ objective: "drive signups" }, (p) => expect(p.objective).toBe("drive signups")],
      [{ brand_notes: "warm, playful" }, (p) => expect(p.brand_notes).toBe("warm, playful")],
    ];
    for (const [body, assertFn] of fields) {
      const res = await mount(routes.updateVideoProject, auth)(req("PATCH", `/video-projects/${projectId}`, body));
      expect(res.status).toBe(200);
      assertFn((await res.json()).video_project);
    }
  });

  test("rejects an update with no fields", async () => {
    const projectId = await createProject();
    const res = await mount(routes.updateVideoProject, auth)(req("PATCH", `/video-projects/${projectId}`, {}));
    expect(res.status).toBe(400);
    expect((await res.json()).message).toContain("at least one field");
  });

  test("full-load surfaces an active job in active_jobs", async () => {
    const projectId = await createProject();
    const nodeId = uuid();
    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [{ id: nodeId, node_type: "video_generation", position: {}, config: {} }],
        edges: [],
      }),
    );
    await pool.query(
      `INSERT INTO video_generation_jobs (video_project_id, node_id, job_type, status, input)
       VALUES ($1, $2, 'video', 'running', '{"prompt":"pan"}'::jsonb)`,
      [projectId, nodeId],
    );
    const loaded = (await (
      await mount(routes.getVideoProject, auth)(req("GET", `/video-projects/${projectId}`))
    ).json()) as { active_jobs: { status: string; input: Record<string, unknown> }[] };
    expect(loaded.active_jobs).toHaveLength(1);
    expect(loaded.active_jobs[0]?.status).toBe("running");
    expect(loaded.active_jobs[0]?.input.prompt).toBe("pan");
  });

  test("cancelling a node job publishes a durable delta and survives full-load", async () => {
    const projectId = await createProject();
    const nodeId = uuid();
    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [{ id: nodeId, node_type: "video_generation", position: {}, config: {} }],
        edges: [],
      }),
    );
    const job = await pool.query<{ id: string }>(
      `INSERT INTO video_generation_jobs
         (video_project_id, node_id, job_type, status, model, cost_usd, input)
       VALUES ($1, $2, 'video', 'running', 'google/veo-3.1-lite', 0.12, '{}'::jsonb)
       RETURNING id`,
      [projectId, nodeId],
    );
    const jobId = firstRow(job.rows, "generation job").id;
    const published: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const eventRoutes = createVideoStudioRoutes(pool, {
      publish: async (_id, event) => {
        published.push(event);
      },
      subscribe: async () => {},
      unsubscribe: async () => {},
      shutdown: async () => {},
    });

    const cancelled = await mount(
      eventRoutes.cancelJob,
      auth,
    )(req("POST", `/video-projects/${projectId}/jobs/${jobId}/cancel`));
    expect(cancelled.status).toBe(200);
    expect(published).toEqual([
      {
        type: "video_job_cancelled",
        payload: {
          video_project_id: projectId,
          job_id: jobId,
          node_id: nodeId,
          job_type: "video",
          model: "google/veo-3.1-lite",
          cost_usd: "0.120000",
        },
      },
    ]);

    const loaded = (await (
      await mount(eventRoutes.getVideoProject, auth)(req("GET", `/video-projects/${projectId}`))
    ).json()) as { active_jobs: Array<{ id: string; status: string; model: string | null }> };
    expect(loaded.active_jobs).toContainEqual(
      expect.objectContaining({
        id: jobId,
        status: "cancelled",
        model: "google/veo-3.1-lite",
      }),
    );
  });

  test("wiring a video node to the clip_sequence after generation appends its latest clip", async () => {
    const projectId = await createProject();
    const videoNodeId = uuid();
    const seqNodeId = uuid();
    const nodes = [
      { id: videoNodeId, node_type: "video_generation", position: {}, config: {} },
      { id: seqNodeId, node_type: "clip_sequence", position: {}, config: {} },
    ];
    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(req("PUT", `/video-projects/${projectId}/graph`, { nodes, edges: [] }));
    const asset = await pool.query<{ id: string }>(
      `INSERT INTO video_assets (video_project_id, node_id, kind, storage_path, mime_type, size_bytes)
       VALUES ($1, $2, 'generated_clip', 'k/late.mp4', 'video/mp4', 2048) RETURNING id`,
      [projectId, videoNodeId],
    );
    const clipId = firstRow(asset.rows, "generated clip").id;
    const clipEdge = {
      source_node_id: videoNodeId,
      source_handle: "out",
      target_node_id: seqNodeId,
      target_handle: "clip",
    };
    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(req("PUT", `/video-projects/${projectId}/graph`, { nodes, edges: [clipEdge] }));

    const loadClipIds = async () => {
      const res = await mount(routes.getVideoProject, auth)(req("GET", `/video-projects/${projectId}`));
      const json = (await res.json()) as { nodes: { node_type: string; config: Record<string, unknown> }[] };
      return json.nodes.find((n) => n.node_type === "clip_sequence")?.config.clipAssetIds;
    };
    expect(await loadClipIds()).toEqual([clipId]);

    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(req("PUT", `/video-projects/${projectId}/graph`, { nodes, edges: [clipEdge] }));
    expect(await loadClipIds()).toEqual([clipId]);
  });

  async function seedLooseClip(projectId: string, path = "k/loose.mp4"): Promise<string> {
    const res = await pool.query<{ id: string }>(
      `INSERT INTO video_assets (video_project_id, kind, storage_path, mime_type, size_bytes)
       VALUES ($1, 'generated_clip', $2, 'video/mp4', 2048) RETURNING id`,
      [projectId, path],
    );
    return firstRow(res.rows, "loose clip").id;
  }

  test("DELETE asset removes a draft take not in any sequence", async () => {
    const projectId = await createProject();
    const assetId = await seedLooseClip(projectId);
    const res = await mount(routes.deleteAsset, auth)(req("DELETE", `/video-projects/${projectId}/assets/${assetId}`));
    expect(res.status).toBe(204);
    const row = await pool.query(`SELECT 1 FROM video_assets WHERE id = $1`, [assetId]);
    expect(row.rows).toHaveLength(0);
  });

  test("DELETE asset refuses a take that is in the clip sequence", async () => {
    const projectId = await createProject();
    const assetId = await seedLooseClip(projectId, "k/seq.mp4");
    await mount(
      routes.saveVideoProjectGraph,
      auth,
    )(
      req("PUT", `/video-projects/${projectId}/graph`, {
        nodes: [{ id: uuid(), node_type: "clip_sequence", position: {}, config: { clipAssetIds: [assetId] } }],
        edges: [],
      }),
    );
    const res = await mount(routes.deleteAsset, auth)(req("DELETE", `/video-projects/${projectId}/assets/${assetId}`));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { message?: string };
    expect(body.message).toMatch(/in the sequence/i);
    const row = await pool.query(`SELECT 1 FROM video_assets WHERE id = $1`, [assetId]);
    expect(row.rows).toHaveLength(1);
  });

  test("DELETE asset refuses the final_export", async () => {
    const projectId = await createProject();
    const asset = await pool.query<{ id: string }>(
      `INSERT INTO video_assets (video_project_id, kind, storage_path, mime_type, size_bytes)
       VALUES ($1, 'final_export', 'k/final.mp4', 'video/mp4', 9999) RETURNING id`,
      [projectId],
    );
    const finalAssetId = firstRow(asset.rows, "final asset").id;
    const res = await mount(
      routes.deleteAsset,
      auth,
    )(req("DELETE", `/video-projects/${projectId}/assets/${finalAssetId}`));
    expect(res.status).toBe(400);
    const row = await pool.query(`SELECT 1 FROM video_assets WHERE id = $1`, [finalAssetId]);
    expect(row.rows).toHaveLength(1);
  });

  test("DELETE asset 404s for an unknown id", async () => {
    const projectId = await createProject();
    const res = await mount(routes.deleteAsset, auth)(req("DELETE", `/video-projects/${projectId}/assets/${uuid()}`));
    expect(res.status).toBe(404);
  });

  test("DELETE asset across teams collapses to 404", async () => {
    const projectId = await createProject();
    const assetId = await seedLooseClip(projectId, "k/cross.mp4");
    const otherAuth: AuthContext = { ...auth, teamId: otherTeamId };
    const res = await mount(
      routes.deleteAsset,
      otherAuth,
    )(req("DELETE", `/video-projects/${projectId}/assets/${assetId}`));
    expect(res.status).toBe(404);
    const row = await pool.query(`SELECT 1 FROM video_assets WHERE id = $1`, [assetId]);
    expect(row.rows).toHaveLength(1);
  });
});
