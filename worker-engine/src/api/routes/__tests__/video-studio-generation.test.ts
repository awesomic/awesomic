/**
 * Integration tests for the Video Studio generation / export / SSE / asset
 * routes. Real-DB scoped: the generate and export handlers lean on the
 * partial unique indexes a mock pool would not exercise.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { AuthContext } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import { UserSseConnectionRegistry } from "@/api/user-sse-connection-registry.ts";
import type { ProjectEventBus } from "@/events/project-event-bus.ts";
import { getStorageDriver } from "@/storage/index.ts";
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

function fakeBus(): ProjectEventBus {
  return {
    publish: async () => {},
    subscribe: async () => {},
    unsubscribe: async () => {},
    shutdown: async () => {},
  };
}

type BusCallback = (envelope: { type: string; payload: Record<string, unknown>; ts: string }) => void;

/**
 * Bus stub that captures the SSE route's callback so a test can push an event
 * into the live stream, and can be told to reject subscribe / unsubscribe to
 * drive the route's error arms.
 */
function controllableBus(opts: { subscribeRejects?: boolean; unsubscribeRejects?: boolean } = {}): {
  bus: ProjectEventBus;
  emit: (type: string) => void;
} {
  let captured: BusCallback | null = null;
  const bus: ProjectEventBus = {
    publish: async () => {},
    subscribe: async (_id, cb) => {
      if (opts.subscribeRejects) throw new Error("redis subscribe failed");
      captured = cb as unknown as BusCallback;
    },
    unsubscribe: async () => {
      if (opts.unsubscribeRejects) throw new Error("redis unsubscribe failed");
    },
    shutdown: async () => {},
  } as ProjectEventBus;
  return { bus, emit: (type) => captured?.({ type, payload: {}, ts: new Date().toISOString() }) };
}

describe.skipIf(!DB_AVAILABLE)("Video Studio routes — generation / export / SSE / assets", () => {
  let pool: PgPool;
  let routes: ReturnType<typeof createVideoStudioRoutes>;
  let routesNoBus: ReturnType<typeof createVideoStudioRoutes>;
  let teamId: string;
  let userId: string;
  let auth: AuthContext;

  beforeAll(async () => {
    pool = await getTestPool();
    routes = createVideoStudioRoutes(pool as never, fakeBus());
    routesNoBus = createVideoStudioRoutes(pool as never);
    const u = await pool.query<{ id: string }>(
      `INSERT INTO users (email, password_hash)
       VALUES ('vsg-' || gen_random_uuid() || '@test.local', 'hash') RETURNING id`,
    );
    userId = u.rows[0]?.id as string;
    const t = await pool.query<{ id: string }>(
      `INSERT INTO teams (name, slug) VALUES ('vsg', 'vsg-' || gen_random_uuid()) RETURNING id`,
    );
    teamId = t.rows[0]?.id as string;
    auth = {
      userId,
      email: "vsg@test.local",
      name: "VSG User",
      userRole: "user",
      sessionToken: "session-token",
      teamId,
      teamName: "vsg",
      teamRole: "member",
    };
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM video_projects WHERE team_id = $1`, [teamId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await teardownPool();
  });

  function req(method: string, path: string, body?: unknown): Request {
    return new Request(`http://localhost${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function createProject(): Promise<string> {
    const p = await pool.query<{ id: string }>(
      `INSERT INTO video_projects (team_id, created_by, title, platform, aspect_ratio, duration_target_seconds)
       VALUES ($1, $2, 'Gen Project', 'tiktok', '9:16', 15) RETURNING id`,
      [teamId, userId],
    );
    const id = p.rows[0]?.id;
    if (!id) throw new Error("failed to create video project");
    return id;
  }

  /** Insert a graph node directly so generate can target it. */
  async function seedNode(projectId: string, nodeType: string, config: Record<string, unknown>): Promise<string> {
    const nodeId = uuid();
    await pool.query(
      `INSERT INTO video_graph_nodes (id, video_project_id, node_type, position, config)
       VALUES ($1, $2, $3, '{}'::jsonb, $4::jsonb)`,
      [nodeId, projectId, nodeType, JSON.stringify(config)],
    );
    return nodeId;
  }

  async function seedEdge(
    projectId: string,
    sourceNodeId: string,
    sourceHandle: string,
    targetNodeId: string,
    targetHandle: string,
  ): Promise<void> {
    await pool.query(
      `INSERT INTO video_graph_edges (video_project_id, source_node_id, source_handle, target_node_id, target_handle)
       VALUES ($1, $2, $3, $4, $5)`,
      [projectId, sourceNodeId, sourceHandle, targetNodeId, targetHandle],
    );
  }

  async function seedAsset(projectId: string, nodeId: string | null, kind: string): Promise<string> {
    const assetId = uuid();
    await pool.query(
      `INSERT INTO video_assets (id, video_project_id, node_id, kind, storage_path, mime_type, size_bytes)
       VALUES ($1, $2, $3, $4, $5, 'image/png', 128)`,
      [assetId, projectId, nodeId, kind, `teams/${teamId}/video-projects/${projectId}/assets/${assetId}/keyframe.png`],
    );
    return assetId;
  }

  test("generate enqueues a queued job and copies the node config into input", async () => {
    const projectId = await createProject();
    const nodeId = await seedNode(projectId, "image_generation", { prompt: "a neon city", model: "img-x" });

    const res = await mount(
      routes.generateNode,
      auth,
    )(req("POST", `/video-projects/${projectId}/nodes/${nodeId}/generate`));
    expect(res.status).toBe(201);
    const json = (await res.json()) as { job_id: string; status: string; job_type: string };
    expect(json.status).toBe("queued");
    expect(json.job_type).toBe("image");

    const job = await pool.query<{ status: string; job_type: string; input: unknown; model: string | null }>(
      `SELECT status, job_type, input, model FROM video_generation_jobs WHERE id = $1`,
      [json.job_id],
    );
    expect(job.rows[0]?.status).toBe("queued");
    expect(job.rows[0]?.model).toBe("img-x");
    const input = job.rows[0]?.input as Record<string, unknown>;
    expect(input.prompt).toBe("a neon city");
  });

  test("manual Run rejects an unsupported Veo duration before enqueueing a paid job", async () => {
    const projectId = await createProject();
    const nodeId = await seedNode(projectId, "video_generation", {
      prompt: "water ripples behind a title",
      model: "google/veo-3.1-lite",
      seconds: 5,
    });

    const res = await mount(
      routes.generateNode,
      auth,
    )(req("POST", `/video-projects/${projectId}/nodes/${nodeId}/generate`));

    expect(res.status).toBe(400);
    const json = (await res.json()) as { message?: string };
    expect(json.message).toContain("supports clip durations of 4, 6, or 8 seconds; received 5");
    const jobs = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM video_generation_jobs WHERE video_project_id = $1 AND node_id = $2`,
      [projectId, nodeId],
    );
    expect(jobs.rows[0]?.count).toBe("0");
  });

  test("generate on a video node wired to an image_generation node resolves the generated keyframe into input.imageAssetId", async () => {
    const projectId = await createProject();
    const imgGen = await seedNode(projectId, "image_generation", { prompt: "a cat" });
    const assetId = await seedAsset(projectId, imgGen, "generated_image");
    const video = await seedNode(projectId, "video_generation", {
      prompt: "slow pan",
      model: "google/veo-3.1-lite",
    });
    await seedEdge(projectId, imgGen, "image", video, "image");

    const res = await mount(
      routes.generateNode,
      auth,
    )(req("POST", `/video-projects/${projectId}/nodes/${video}/generate`));
    expect(res.status).toBe(201);
    const { job_id: jobId } = (await res.json()) as { job_id: string };

    const job = await pool.query<{ input: unknown }>(`SELECT input FROM video_generation_jobs WHERE id = $1`, [jobId]);
    const input = job.rows[0]?.input as Record<string, unknown>;
    expect(input.imageAssetId).toBe(assetId);
  });

  test("generate on a video node preserves first/last/reference image handle intent", async () => {
    const projectId = await createProject();
    const first = await seedNode(projectId, "image_input", { assetId: "00000000-0000-4000-8000-000000000101" });
    const last = await seedNode(projectId, "image_input", { assetId: "00000000-0000-4000-8000-000000000102" });
    const ref = await seedNode(projectId, "image_input", { assetId: "00000000-0000-4000-8000-000000000103" });
    const video = await seedNode(projectId, "video_generation", {
      prompt: "camera push",
      model: "bytedance/seedance-2.0-fast",
    });
    await seedEdge(projectId, first, "out", video, "first_frame");
    await seedEdge(projectId, last, "out", video, "last_frame");
    await seedEdge(projectId, ref, "out", video, "reference");

    const res = await mount(
      routes.generateNode,
      auth,
    )(req("POST", `/video-projects/${projectId}/nodes/${video}/generate`));
    expect(res.status).toBe(201);
    const { job_id: jobId } = (await res.json()) as { job_id: string };

    const job = await pool.query<{ input: unknown }>(`SELECT input FROM video_generation_jobs WHERE id = $1`, [jobId]);
    const input = job.rows[0]?.input as Record<string, unknown>;
    expect(input.firstFrameAssetId).toBe("00000000-0000-4000-8000-000000000101");
    expect(input.lastFrameAssetId).toBe("00000000-0000-4000-8000-000000000102");
    expect(input.referenceImageAssetIds).toEqual(["00000000-0000-4000-8000-000000000103"]);
    expect(input.imageAssetId).toBeUndefined();
  });

  test("generate on a video node wired to an image_generation node with no result yet is rejected with 409", async () => {
    const projectId = await createProject();
    const imgGen = await seedNode(projectId, "image_generation", { prompt: "a cat" });
    const video = await seedNode(projectId, "video_generation", { prompt: "slow pan" });
    await seedEdge(projectId, imgGen, "image", video, "image");

    const res = await mount(
      routes.generateNode,
      auth,
    )(req("POST", `/video-projects/${projectId}/nodes/${video}/generate`));
    expect(res.status).toBe(409);
    const json = (await res.json()) as { code?: string };
    expect(json.code).toBe("UPSTREAM_IMAGE_NOT_READY");
  });

  test("a second Run on a node with an in-flight job is rejected with 409", async () => {
    const projectId = await createProject();
    const nodeId = await seedNode(projectId, "video_generation", {
      prompt: "pan left",
      model: "google/veo-3.1-lite",
    });

    const first = await mount(
      routes.generateNode,
      auth,
    )(req("POST", `/video-projects/${projectId}/nodes/${nodeId}/generate`));
    expect(first.status).toBe(201);

    const second = await mount(
      routes.generateNode,
      auth,
    )(req("POST", `/video-projects/${projectId}/nodes/${nodeId}/generate`));
    expect(second.status).toBe(409);
    const json = (await second.json()) as { code?: string };
    expect(json.code).toBe("JOB_ALREADY_IN_FLIGHT");
  });

  test("generate rejects a non-generation node type with a 400", async () => {
    const projectId = await createProject();
    const nodeId = await seedNode(projectId, "text_input", {});
    const res = await mount(
      routes.generateNode,
      auth,
    )(req("POST", `/video-projects/${projectId}/nodes/${nodeId}/generate`));
    expect(res.status).toBe(400);
  });

  test("cancel flips an in-flight job to cancelled", async () => {
    const projectId = await createProject();
    const nodeId = await seedNode(projectId, "video_generation", {
      prompt: "zoom",
      model: "google/veo-3.1-lite",
    });
    const gen = await mount(
      routes.generateNode,
      auth,
    )(req("POST", `/video-projects/${projectId}/nodes/${nodeId}/generate`));
    const { job_id: jobId } = (await gen.json()) as { job_id: string };

    const res = await mount(routes.cancelJob, auth)(req("POST", `/video-projects/${projectId}/jobs/${jobId}/cancel`));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { status: string };
    expect(json.status).toBe("cancelled");

    const job = await pool.query<{ status: string }>(`SELECT status FROM video_generation_jobs WHERE id = $1`, [jobId]);
    expect(job.rows[0]?.status).toBe("cancelled");
  });

  test("get-job returns the job's current status", async () => {
    const projectId = await createProject();
    const nodeId = await seedNode(projectId, "image_generation", { prompt: "sunset" });
    const gen = await mount(
      routes.generateNode,
      auth,
    )(req("POST", `/video-projects/${projectId}/nodes/${nodeId}/generate`));
    const { job_id: jobId } = (await gen.json()) as { job_id: string };

    const res = await mount(routes.getJob, auth)(req("GET", `/video-projects/${projectId}/jobs/${jobId}`));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { job: { id: string; status: string; input: Record<string, unknown> } };
    expect(json.job.id).toBe(jobId);
    expect(json.job.status).toBe("queued");
    expect(json.job.input.prompt).toBe("sunset");
  });

  test("get-job 404s for an unknown job id", async () => {
    const projectId = await createProject();
    const res = await mount(routes.getJob, auth)(req("GET", `/video-projects/${projectId}/jobs/${uuid()}`));
    expect(res.status).toBe(404);
  });

  test("export is rejected with 400 when no clip sequence has clips", async () => {
    const projectId = await createProject();
    const res = await mount(routes.exportProject, auth)(req("POST", `/video-projects/${projectId}/export`));
    expect(res.status).toBe(400);
  });

  test("export enqueues an export job for the project", async () => {
    const projectId = await createProject();
    await seedNode(projectId, "clip_sequence", { clipAssetIds: [uuid()] });
    const res = await mount(routes.exportProject, auth)(req("POST", `/video-projects/${projectId}/export`));
    expect(res.status).toBe(201);
    const json = (await res.json()) as { job_id: string; job_type: string; status: string };
    expect(json.job_type).toBe("export");
    expect(json.status).toBe("queued");

    const job = await pool.query<{ job_type: string; status: string }>(
      `SELECT job_type, status FROM video_generation_jobs WHERE id = $1`,
      [json.job_id],
    );
    expect(job.rows[0]?.job_type).toBe("export");

    // A second export while the first is in flight is rejected (409).
    const dup = await mount(routes.exportProject, auth)(req("POST", `/video-projects/${projectId}/export`));
    expect(dup.status).toBe(409);
  });

  test("swap replaces a clip in the sequence in place and marks export stale when a final cut exists", async () => {
    const projectId = await createProject();
    const clipA = await seedAsset(projectId, null, "generated_clip");
    const clipB = await seedAsset(projectId, null, "generated_clip");
    const seqId = await seedNode(projectId, "clip_sequence", { clipAssetIds: [clipA] });
    await seedAsset(projectId, null, "final_export");

    const res = await mount(
      routes.swapClip,
      auth,
    )(
      req("POST", `/video-projects/${projectId}/clip-sequence/${seqId}/swap`, {
        old_asset_id: clipA,
        new_asset_id: clipB,
      }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { clip_asset_ids: string[]; export_stale: boolean };
    expect(json.clip_asset_ids).toEqual([clipB]);
    expect(json.export_stale).toBe(true);

    const proj = await pool.query<{ export_stale: boolean }>(`SELECT export_stale FROM video_projects WHERE id = $1`, [
      projectId,
    ]);
    expect(proj.rows[0]?.export_stale).toBe(true);
  });

  test("swap rejects an old_asset_id that is not in the sequence with 400", async () => {
    const projectId = await createProject();
    const clipA = await seedAsset(projectId, null, "generated_clip");
    const clipB = await seedAsset(projectId, null, "generated_clip");
    const seqId = await seedNode(projectId, "clip_sequence", { clipAssetIds: [] });
    const res = await mount(
      routes.swapClip,
      auth,
    )(
      req("POST", `/video-projects/${projectId}/clip-sequence/${seqId}/swap`, {
        old_asset_id: clipA,
        new_asset_id: clipB,
      }),
    );
    expect(res.status).toBe(400);
  });

  test("asset route streams bytes and honors a Range request", async () => {
    const projectId = await createProject();
    const assetId = uuid();
    const bytes = new Uint8Array(Array.from({ length: 256 }, (_, i) => i));
    const key = `teams/${teamId}/video-projects/${projectId}/assets/${assetId}/clip.mp4`;
    await getStorageDriver().put(key, new Response(bytes).body as ReadableStream, {
      contentType: "video/mp4",
      sizeBytes: bytes.byteLength,
    });
    await pool.query(
      `INSERT INTO video_assets (id, video_project_id, kind, storage_path, mime_type, size_bytes)
       VALUES ($1, $2, 'generated_clip', $3, 'video/mp4', $4)`,
      [assetId, projectId, key, bytes.byteLength],
    );

    const full = await mount(routes.getAsset, auth)(req("GET", `/video-projects/${projectId}/assets/${assetId}`));
    expect(full.status).toBe(200);
    expect(full.headers.get("Content-Type")).toBe("video/mp4");
    expect(full.headers.get("Accept-Ranges")).toBe("bytes");
    expect((await full.arrayBuffer()).byteLength).toBe(256);

    const ranged = new Request(`http://localhost/video-projects/${projectId}/assets/${assetId}`, {
      method: "GET",
      headers: { Range: "bytes=0-9" },
    });
    const partial = await mount(routes.getAsset, auth)(ranged);
    expect(partial.status).toBe(206);
    expect(partial.headers.get("Content-Range")).toBe(`bytes 0-9/256`);
    expect((await partial.arrayBuffer()).byteLength).toBe(10);
  });

  test("asset route rejects an unsatisfiable Range with 416", async () => {
    const projectId = await createProject();
    const assetId = uuid();
    const bytes = new Uint8Array(16);
    const key = `teams/${teamId}/video-projects/${projectId}/assets/${assetId}/x.mp4`;
    await getStorageDriver().put(key, new Response(bytes).body as ReadableStream, {
      contentType: "video/mp4",
      sizeBytes: bytes.byteLength,
    });
    await pool.query(
      `INSERT INTO video_assets (id, video_project_id, kind, storage_path, mime_type, size_bytes)
       VALUES ($1, $2, 'generated_clip', $3, 'video/mp4', $4)`,
      [assetId, projectId, key, bytes.byteLength],
    );
    const ranged = new Request(`http://localhost/video-projects/${projectId}/assets/${assetId}`, {
      method: "GET",
      headers: { Range: "bytes=999-1200" },
    });
    const res = await mount(routes.getAsset, auth)(ranged);
    expect(res.status).toBe(416);
  });

  test("asset route serves a suffix Range so a non-faststart clip can be played", async () => {
    // A `<video>` element reads the tail of an MP4 to find a trailing `moov`
    // atom, which every provider-generated clip has (only the ffmpeg export
    // path writes `+faststart`). This route answered `bytes=-N` with 416, so
    // the player never learned the duration and showed a 0:00 black frame.
    const projectId = await createProject();
    const assetId = uuid();
    const bytes = new Uint8Array(256);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = i;
    const key = `teams/${teamId}/video-projects/${projectId}/assets/${assetId}/tail.mp4`;
    await getStorageDriver().put(key, new Response(bytes).body as ReadableStream, {
      contentType: "video/mp4",
      sizeBytes: bytes.byteLength,
    });
    await pool.query(
      `INSERT INTO video_assets (id, video_project_id, kind, storage_path, mime_type, size_bytes)
       VALUES ($1, $2, 'generated_clip', $3, 'video/mp4', $4)`,
      [assetId, projectId, key, bytes.byteLength],
    );

    const ranged = new Request(`http://localhost/video-projects/${projectId}/assets/${assetId}`, {
      method: "GET",
      headers: { Range: "bytes=-10" },
    });
    const res = await mount(routes.getAsset, auth)(ranged);
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 246-255/256");
    expect(res.headers.get("Content-Length")).toBe("10");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes.slice(246));
  });

  test("SSE events route opens with a text/event-stream response", async () => {
    const projectId = await createProject();
    const ctrl = new AbortController();
    const res = await mount(
      routes.videoEvents,
      auth,
    )(new Request(`http://localhost/video-projects/${projectId}/events`, { signal: ctrl.signal }));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    ctrl.abort();
  });

  test("SSE events route closes when account admission disconnects the user", async () => {
    const projectId = await createProject();
    const userConnections = new UserSseConnectionRegistry();
    const sseRoutes = createVideoStudioRoutes(pool as never, fakeBus(), { userSseConnections: userConnections });
    const res = await mount(
      sseRoutes.videoEvents,
      auth,
    )(new Request(`http://localhost/video-projects/${projectId}/events`));
    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    if (!reader) throw new Error("expected video event response body");
    expect((await reader.read()).done).toBe(false);

    userConnections.disconnectUser(auth.userId);

    expect((await reader.read()).done).toBe(true);
  });

  test("SSE events route 503s when no event bus is wired", async () => {
    const projectId = await createProject();
    const res = await mount(routesNoBus.videoEvents, auth)(req("GET", `/video-projects/${projectId}/events`));
    expect(res.status).toBe(503);
  });

  test("SSE stream forwards a published event then survives an enqueue after the reader is cancelled", async () => {
    const projectId = await createProject();
    const { bus, emit } = controllableBus();
    const sseRoutes = createVideoStudioRoutes(pool as never, bus);
    const ctrl = new AbortController();
    const res = await mount(
      sseRoutes.videoEvents,
      auth,
    )(new Request(`http://localhost/video-projects/${projectId}/events`, { signal: ctrl.signal }));
    expect(res.status).toBe(200);

    const reader = (res.body as ReadableStream).getReader();
    await reader.read();
    emit("video_job_completed");
    const framed = await reader.read();
    expect(new TextDecoder().decode(framed.value)).toContain("video_job_completed");

    await reader.cancel();
    expect(() => emit("video_job_failed")).not.toThrow();
    ctrl.abort();
  });

  test("SSE stream closes cleanly even when the bus unsubscribe rejects", async () => {
    const projectId = await createProject();
    const { bus } = controllableBus({ unsubscribeRejects: true });
    const sseRoutes = createVideoStudioRoutes(pool as never, bus);
    const ctrl = new AbortController();
    const res = await mount(
      sseRoutes.videoEvents,
      auth,
    )(new Request(`http://localhost/video-projects/${projectId}/events`, { signal: ctrl.signal }));
    expect(res.status).toBe(200);
    ctrl.abort();
    await new Promise((r) => setTimeout(r, 20));
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
  });

  test("SSE stream cleans up when the bus subscribe rejects", async () => {
    const projectId = await createProject();
    const { bus } = controllableBus({ subscribeRejects: true });
    const sseRoutes = createVideoStudioRoutes(pool as never, bus);
    const res = await mount(
      sseRoutes.videoEvents,
      auth,
    )(new Request(`http://localhost/video-projects/${projectId}/events`));
    // The stream is still created (200); its `start` runs subscribe, which
    // throws — the route logs, skips unsubscribe, and closes the controller.
    expect(res.status).toBe(200);
    const text = await new Response(res.body).text();
    expect(text).toContain("retry: 3000");
  });

  test("cancel echoes the terminal status when the job is already finished", async () => {
    const projectId = await createProject();
    const job = await pool.query<{ id: string }>(
      `INSERT INTO video_generation_jobs (video_project_id, node_id, job_type, status)
       VALUES ($1, NULL, 'export', 'completed') RETURNING id`,
      [projectId],
    );
    const jobId = job.rows[0]!.id;
    const res = await mount(routes.cancelJob, auth)(req("POST", `/video-projects/${projectId}/jobs/${jobId}/cancel`));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { status: string };
    expect(json.status).toBe("completed");
  });

  test("cancel 404s for a job id unknown to the project", async () => {
    const projectId = await createProject();
    const res = await mount(routes.cancelJob, auth)(req("POST", `/video-projects/${projectId}/jobs/${uuid()}/cancel`));
    expect(res.status).toBe(404);
  });

  test("SSE stream emits a keepalive heartbeat on the 10s interval", async () => {
    // The keepalive timer fires at SSE_KEEPALIVE_INTERVAL_MS (10s) to keep
    // proxies from culling an idle connection — wait one tick and assert
    // the `:keepalive` comment frame lands.
    const projectId = await createProject();
    const { bus } = controllableBus();
    const sseRoutes = createVideoStudioRoutes(pool as never, bus);
    const ctrl = new AbortController();
    const res = await mount(
      sseRoutes.videoEvents,
      auth,
    )(new Request(`http://localhost/video-projects/${projectId}/events`, { signal: ctrl.signal }));
    const reader = (res.body as ReadableStream).getReader();
    await reader.read();
    const frame = await reader.read();
    expect(new TextDecoder().decode(frame.value)).toContain(":keepalive");
    ctrl.abort();
  }, 15_000);
});
