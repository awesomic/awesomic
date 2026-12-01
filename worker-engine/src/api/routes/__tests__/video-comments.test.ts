/**
 * Integration tests for the Video Studio comment routes (Bonus 10). Real-DB
 * scoped: the timecode-vs-duration check and the team-scoped access guard are
 * behaviours a mock pool would not exercise.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { AuthContext } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import { getTestPool, isDbReachable, type PgPool, teardownPool } from "../../../__tests__/setup.ts";
import { createVideoCommentRoutes } from "../video-comments.ts";
import { createVideoStudioRoutes } from "../video-studio.ts";

const DB_AVAILABLE = await isDbReachable();

type RouteHandler = (req: Request, ctx: AuthContext) => Promise<Response>;
function mount(handler: RouteHandler, ctx: AuthContext): (req: Request) => Promise<Response> {
  return withErrorHandler((req: Request) => handler(req, ctx));
}

describe.skipIf(!DB_AVAILABLE)("Video Studio comment routes", () => {
  let pool: PgPool;
  let routes: ReturnType<typeof createVideoCommentRoutes>;
  let studioRoutes: ReturnType<typeof createVideoStudioRoutes>;
  let teamId: string;
  let otherTeamId: string;
  let userId: string;
  let auth: AuthContext;
  let projectId: string;
  let assetId: string;
  const published: Array<{ type: string; payload: Record<string, unknown> }> = [];

  beforeAll(async () => {
    pool = await getTestPool();
    const eventBus = {
      publish: async (_projectId: string, event: { type: string; payload: Record<string, unknown> }) => {
        published.push({ type: event.type, payload: event.payload });
      },
      subscribe: async () => {},
      unsubscribe: async () => {},
      shutdown: async () => {},
    };
    routes = createVideoCommentRoutes(pool as never, eventBus as never);
    studioRoutes = createVideoStudioRoutes(pool as never);

    const u = await pool.query<{ id: string }>(
      `INSERT INTO users (email, password_hash) VALUES ('vc-' || gen_random_uuid() || '@test.local', 'hash') RETURNING id`,
    );
    userId = u.rows[0]?.id as string;
    const t = await pool.query<{ id: string }>(
      `INSERT INTO teams (name, slug) VALUES ('vc', 'vc-' || gen_random_uuid()) RETURNING id`,
    );
    teamId = t.rows[0]?.id as string;
    const t2 = await pool.query<{ id: string }>(
      `INSERT INTO teams (name, slug) VALUES ('vc-o', 'vc-o-' || gen_random_uuid()) RETURNING id`,
    );
    otherTeamId = t2.rows[0]?.id as string;

    auth = {
      userId,
      email: "vc@test.local",
      name: "VC User",
      userRole: "user",
      sessionToken: "session-token",
      teamId,
      teamName: "vc",
      teamRole: "member",
    };

    const p = await pool.query<{ id: string }>(
      `INSERT INTO video_projects (team_id, created_by, title) VALUES ($1, $2, 'fixture') RETURNING id`,
      [teamId, userId],
    );
    projectId = p.rows[0]?.id as string;
    const a = await pool.query<{ id: string }>(
      `INSERT INTO video_assets (video_project_id, kind, storage_path, mime_type, size_bytes, duration_seconds)
       VALUES ($1, 'final_export', 'k/final.mp4', 'video/mp4', 4096, 10) RETURNING id`,
      [projectId],
    );
    assetId = a.rows[0]?.id as string;
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM video_projects WHERE team_id = ANY($1)`, [[teamId, otherTeamId]]);
    await pool.query(`DELETE FROM teams WHERE id = ANY($1)`, [[teamId, otherTeamId]]);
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

  async function createComment(body: Record<string, unknown>, ctx: AuthContext = auth): Promise<Response> {
    return mount(
      routes.createComment,
      ctx,
    )(req("POST", `/video-projects/${projectId}/comments`, { frame_x: 0.5, frame_y: 0.5, ...body }));
  }

  test("creates a comment anchored to a frame position + timecode, defaulting status open", async () => {
    const res = await createComment({
      video_asset_id: assetId,
      frame_x: 0.25,
      frame_y: 0.75,
      timecode_seconds: 2.5,
      text: "scene two too blue",
    });
    expect(res.status).toBe(201);
    const json = (await res.json()) as { comment: Record<string, unknown> };
    expect(json.comment.video_asset_id).toBe(assetId);
    expect(json.comment.frame_x).toBe(0.25);
    expect(json.comment.frame_y).toBe(0.75);
    expect(json.comment.timecode_seconds).toBe(2.5);
    expect(json.comment.status).toBe("open");
    expect(json.comment.author_id).toBe(userId);
    expect(json.comment.author_name).toBe("VC User");
  });

  test("rechecks the account fence inside the comment insert", async () => {
    await pool.query("UPDATE users SET disabled = TRUE WHERE id = $1", [userId]);
    try {
      const res = await createComment({
        video_asset_id: assetId,
        timecode_seconds: 2,
        text: "must not land after deletion admission",
      });
      expect(res.status).toBe(403);
      expect(
        (await pool.query("SELECT 1 FROM video_comments WHERE text = $1", ["must not land after deletion admission"]))
          .rows,
      ).toEqual([]);
    } finally {
      await pool.query("UPDATE users SET disabled = FALSE WHERE id = $1", [userId]);
    }
  });

  test("rejects a frame coordinate outside [0,1]", async () => {
    const res = await createComment({ video_asset_id: assetId, frame_x: 1.5, timecode_seconds: 1, text: "off frame" });
    expect(res.status).toBe(400);
  });

  test("rejects a timecode beyond the asset duration", async () => {
    const res = await createComment({ video_asset_id: assetId, timecode_seconds: 99, text: "way past the end" });
    expect(res.status).toBe(400);
  });

  test("rejects a comment whose asset is not in this project (404)", async () => {
    const res = await createComment({ video_asset_id: crypto.randomUUID(), timecode_seconds: 1, text: "ghost asset" });
    expect(res.status).toBe(404);
  });

  test("rejects empty text", async () => {
    const res = await createComment({ video_asset_id: assetId, timecode_seconds: 1, text: "   " });
    expect(res.status).toBe(400);
  });

  test("updates text and resolves, stamping resolved_at; reopen clears it", async () => {
    const created = (await (
      await createComment({ video_asset_id: assetId, timecode_seconds: 3, text: "draft" })
    ).json()) as {
      comment: { id: string };
    };
    const id = created.comment.id;

    const patched = await mount(
      routes.updateComment,
      auth,
    )(req("PATCH", `/video-projects/${projectId}/comments/${id}`, { text: "edited", status: "resolved" }));
    expect(patched.status).toBe(200);
    const pj = (await patched.json()) as { comment: Record<string, unknown> };
    expect(pj.comment.text).toBe("edited");
    expect(pj.comment.status).toBe("resolved");
    expect(pj.comment.resolved_at).not.toBeNull();

    const reopened = await mount(
      routes.updateComment,
      auth,
    )(req("PATCH", `/video-projects/${projectId}/comments/${id}`, { status: "open" }));
    const rj = (await reopened.json()) as { comment: Record<string, unknown> };
    expect(rj.comment.status).toBe("open");
    expect(rj.comment.resolved_at).toBeNull();
  });

  test("rejects an unknown status value", async () => {
    const created = (await (
      await createComment({ video_asset_id: assetId, timecode_seconds: 4, text: "x" })
    ).json()) as {
      comment: { id: string };
    };
    const res = await mount(
      routes.updateComment,
      auth,
    )(req("PATCH", `/video-projects/${projectId}/comments/${created.comment.id}`, { status: "archived" }));
    expect(res.status).toBe(400);
  });

  test("delete is author-or-admin only", async () => {
    const created = (await (
      await createComment({ video_asset_id: assetId, timecode_seconds: 5, text: "mine" })
    ).json()) as {
      comment: { id: string };
    };
    const id = created.comment.id;

    const stranger: AuthContext = { ...auth, userId: crypto.randomUUID() };
    const forbidden = await mount(
      routes.deleteComment,
      stranger,
    )(req("DELETE", `/video-projects/${projectId}/comments/${id}`));
    expect(forbidden.status).toBe(403);

    const admin: AuthContext = { ...auth, userId: crypto.randomUUID(), userRole: "admin" };
    const ok = await mount(routes.deleteComment, admin)(req("DELETE", `/video-projects/${projectId}/comments/${id}`));
    expect(ok.status).toBe(200);
  });

  // The text is published under the author's name, so only the author (or an
  // admin) may rewrite it; moving the status is shared review work.
  test("editing the text is author-or-admin only; a teammate may still resolve", async () => {
    const created = (await (
      await createComment({ video_asset_id: assetId, timecode_seconds: 5, text: "original" })
    ).json()) as {
      comment: { id: string };
    };
    const id = created.comment.id;
    const path = `/video-projects/${projectId}/comments/${id}`;
    const teammate: AuthContext = { ...auth, userId: crypto.randomUUID() };

    const forbidden = await mount(routes.updateComment, teammate)(req("PATCH", path, { text: "words put in mouth" }));
    expect(forbidden.status).toBe(403);
    const unchanged = await pool.query<{ text: string }>(`SELECT text FROM video_comments WHERE id = $1`, [id]);
    expect(unchanged.rows[0]?.text).toBe("original");

    const resolved = await mount(routes.updateComment, teammate)(req("PATCH", path, { status: "resolved" }));
    expect(resolved.status).toBe(200);

    const admin: AuthContext = { ...auth, userId: crypto.randomUUID(), userRole: "admin" };
    const edited = await mount(routes.updateComment, admin)(req("PATCH", path, { text: "moderated" }));
    expect(edited.status).toBe(200);
  });

  test("cross-team access collapses to 404", async () => {
    const outsider: AuthContext = { ...auth, teamId: otherTeamId, teamName: "vc-o" };
    const res = await createComment({ video_asset_id: assetId, timecode_seconds: 1, text: "not my team" }, outsider);
    expect(res.status).toBe(404);
  });

  test("full-load GET /:id includes the project's comments", async () => {
    await createComment({ video_asset_id: assetId, timecode_seconds: 6, text: "in the full load" });
    const res = await mount(studioRoutes.getVideoProject, auth)(req("GET", `/video-projects/${projectId}`));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { comments: Array<{ text: string; timecode_seconds: number }> };
    expect(Array.isArray(json.comments)).toBe(true);
    expect(json.comments.some((c) => c.text === "in the full load")).toBe(true);
    for (const c of json.comments) expect(typeof c.timecode_seconds).toBe("number");
  });

  test("full-load comments carry author_detached_reason, which the UI schema requires", async () => {
    const res = await mount(studioRoutes.getVideoProject, auth)(req("GET", `/video-projects/${projectId}`));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { comments: Array<Record<string, unknown>> };
    expect(json.comments.length).toBeGreaterThan(0);
    for (const c of json.comments) expect("author_detached_reason" in c).toBe(true);
  });

  test("publishes the right SSE event per mutation (resolve is distinct from update)", async () => {
    published.length = 0;
    const created = (await (
      await createComment({ video_asset_id: assetId, timecode_seconds: 7, text: "sse" })
    ).json()) as { comment: { id: string } };
    const id = created.comment.id;
    expect(published.at(-1)?.type).toBe("video_comment_created");

    await mount(
      routes.updateComment,
      auth,
    )(req("PATCH", `/video-projects/${projectId}/comments/${id}`, { text: "edit" }));
    expect(published.at(-1)?.type).toBe("video_comment_updated");

    await mount(
      routes.updateComment,
      auth,
    )(req("PATCH", `/video-projects/${projectId}/comments/${id}`, { status: "resolved" }));
    expect(published.at(-1)?.type).toBe("video_comment_resolved");

    await mount(routes.deleteComment, auth)(req("DELETE", `/video-projects/${projectId}/comments/${id}`));
    const last = published.at(-1);
    expect(last?.type).toBe("video_comment_deleted");
    expect(last?.payload.comment_id).toBe(id);
    expect(last?.payload.video_asset_id).toBe(assetId);
  });

  test("revise re-runs the clip's node with the comment appended and links the job to the comment", async () => {
    const nodeRes = await pool.query<{ id: string }>(
      `INSERT INTO video_graph_nodes (video_project_id, node_type, position, config)
       VALUES ($1, 'video_generation', '{}'::jsonb, '{}'::jsonb) RETURNING id`,
      [projectId],
    );
    const nodeId = nodeRes.rows[0]!.id;
    const clipRes = await pool.query<{ id: string }>(
      `INSERT INTO video_assets (video_project_id, node_id, kind, storage_path, mime_type, size_bytes, duration_seconds)
       VALUES ($1, $2, 'generated_clip', 'k/clip.mp4', 'video/mp4', 2048, 5) RETURNING id`,
      [projectId, nodeId],
    );
    const clipId = clipRes.rows[0]!.id;
    await pool.query(
      `INSERT INTO video_generation_jobs (video_project_id, node_id, job_type, status, model, input)
       VALUES ($1, $2, 'video', 'completed', 'veo', '{"prompt":"pan left"}'::jsonb)`,
      [projectId, nodeId],
    );
    const cRes = await pool.query<{ id: string }>(
      `INSERT INTO video_comments (video_project_id, video_asset_id, frame_x, frame_y, timecode_seconds, text)
       VALUES ($1, $2, 0.5, 0.5, 1.0, 'make the hook punchier') RETURNING id`,
      [projectId, clipId],
    );
    const commentId = cRes.rows[0]!.id;

    const res = await mount(
      routes.reviseScene,
      auth,
    )(req("POST", `/video-projects/${projectId}/comments/${commentId}/revise`));
    expect(res.status).toBe(201);
    const json = (await res.json()) as { node_id: string; job_id: string };
    expect(json.node_id).toBe(nodeId);

    const job = await pool.query<{
      input: Record<string, unknown>;
      source_video_comment_id: string | null;
      node_id: string;
    }>(`SELECT input, source_video_comment_id, node_id FROM video_generation_jobs WHERE id = $1`, [json.job_id]);
    expect(job.rows[0]?.source_video_comment_id).toBe(commentId);
    expect(job.rows[0]?.node_id).toBe(nodeId);
    const prompt = String(job.rows[0]?.input.prompt);
    expect(prompt).toContain("make the hook punchier");
    expect(prompt).toContain("pan left");
  });

  // "Revise scene" lets anyone on the project word the note; the comment stays
  // its author's. The prompt rides on the job, so no text PATCH is needed.
  test("a teammate revises someone else's comment with their own wording, leaving the comment as written", async () => {
    const nodeRes = await pool.query<{ id: string }>(
      `INSERT INTO video_graph_nodes (video_project_id, node_type, position, config)
       VALUES ($1, 'video_generation', '{}'::jsonb, '{}'::jsonb) RETURNING id`,
      [projectId],
    );
    const nodeId = nodeRes.rows[0]!.id;
    const clipRes = await pool.query<{ id: string }>(
      `INSERT INTO video_assets (video_project_id, node_id, kind, storage_path, mime_type, size_bytes, duration_seconds)
       VALUES ($1, $2, 'generated_clip', 'k/clip2.mp4', 'video/mp4', 2048, 5) RETURNING id`,
      [projectId, nodeId],
    );
    await pool.query(
      `INSERT INTO video_generation_jobs (video_project_id, node_id, job_type, status, model, input)
       VALUES ($1, $2, 'video', 'completed', 'veo', '{"prompt":"zoom in"}'::jsonb)`,
      [projectId, nodeId],
    );
    const created = (await (
      await createComment({ video_asset_id: clipRes.rows[0]!.id, timecode_seconds: 1, text: "author's note" })
    ).json()) as { comment: { id: string } };
    const commentId = created.comment.id;
    const teammate: AuthContext = { ...auth, userId: crypto.randomUUID() };

    const res = await mount(
      routes.reviseScene,
      teammate,
    )(req("POST", `/video-projects/${projectId}/comments/${commentId}/revise`, { prompt: "brighter sky" }));
    expect(res.status).toBe(201);

    const { job_id } = (await res.json()) as { job_id: string };
    const job = await pool.query<{ input: Record<string, unknown> }>(
      `SELECT input FROM video_generation_jobs WHERE id = $1`,
      [job_id],
    );
    expect(String(job.rows[0]?.input.prompt)).toContain("Revision note: brighter sky");
    const comment = await pool.query<{ text: string }>(`SELECT text FROM video_comments WHERE id = $1`, [commentId]);
    expect(comment.rows[0]?.text).toBe("author's note");

    const empty = await mount(
      routes.reviseScene,
      teammate,
    )(req("POST", `/video-projects/${projectId}/comments/${commentId}/revise`, { prompt: "  " }));
    expect(empty.status).toBe(400);
  });

  test("revise rejects a comment anchored to a non-revisable asset with 400", async () => {
    const cRes = await pool.query<{ id: string }>(
      `INSERT INTO video_comments (video_project_id, video_asset_id, frame_x, frame_y, timecode_seconds, text)
       VALUES ($1, $2, 0.5, 0.5, 1.0, 'fix this') RETURNING id`,
      [projectId, assetId],
    );
    const res = await mount(
      routes.reviseScene,
      auth,
    )(req("POST", `/video-projects/${projectId}/comments/${cRes.rows[0]!.id}/revise`));
    expect(res.status).toBe(400);
  });
});
