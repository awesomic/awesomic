import { describe, expect, spyOn, test } from "bun:test";
import { CANONICAL_VIDEO_GENERATE_TOOL_NAME, VIDEO_STUDIO_TOOL_NAMES } from "@/agent/capabilities/video-studio-tool.ts";
import type { PgPool } from "@/db/pool.ts";
import { runtimeProxySessionHeaders } from "@/runtime/runtime-wire.ts";
import { VIDEO_GENERATION_STILL_RUNNING_CODE } from "@/tools/mcp-video-studio.ts";
import { VIDEO_STUDIO_LIST_TOOLS_ACTION, VIDEO_STUDIO_PROXY_PREFIX } from "@/video-studio/agent-broker-contract.ts";
import { issueSandboxToken, revokeSandboxToken } from "../proxy/tokens.ts";
import { handleVideoStudioProxy } from "../proxy/video-studio.ts";

const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const TASK_ID = "22222222-3333-4444-8555-666666666666";
const TEAM_ID = "33333333-4444-4555-8666-777777777777";
const VIDEO_PROJECT_ID = "44444444-5555-4666-8777-888888888888";
const CANONICAL_PROJECT_ID = "55555555-6666-4777-8888-999999999999";
const SHOT_ID = "66666666-7777-4888-8999-aaaaaaaaaaaa";

function request(token: string | null, body: unknown): Request {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...runtimeProxySessionHeaders(SESSION_ID),
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Request(`https://worker.example.com${VIDEO_STUDIO_PROXY_PREFIX}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function inspectPool(onSession?: (value: unknown) => void, taskProjectId: string | null = null): PgPool {
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith("BEGIN") || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
    if (sql.includes("SELECT task_id FROM agent_sessions")) {
      onSession?.(params[0]);
      return { rows: [{ task_id: TASK_ID }] };
    }
    if (sql.includes("FROM tasks t"))
      return {
        rows: [
          {
            session_id: SESSION_ID,
            task_id: TASK_ID,
            team_id: TEAM_ID,
            project_id: taskProjectId,
            created_by: TEAM_ID,
            cwd_path: "/tmp/requesting-video-workspace",
          },
        ],
      };
    if (sql.includes("v.checksum_sha256 AS sha256"))
      return {
        rows: [
          {
            job_id: SHOT_ID,
            file_id: TEAM_ID,
            version_id: TASK_ID,
            file_path: `video/assets/shots/shot/take-${SHOT_ID}.mp4`,
            mime_type: "video/mp4",
            size_bytes: 12,
            sha256: "a".repeat(64),
            storage_path: "accepted/version",
          },
        ],
      };
    if (sql.includes("SELECT project_id, team_id FROM tasks")) {
      return { rows: [{ project_id: taskProjectId, team_id: TEAM_ID }] };
    }
    if (sql.includes("SELECT project_id FROM tasks")) return { rows: [{ project_id: taskProjectId }] };
    if (sql.includes("SELECT team_id, created_by, project_id FROM tasks"))
      return { rows: [{ team_id: TEAM_ID, created_by: TEAM_ID, project_id: taskProjectId }] };
    if (sql.includes("SELECT team_id FROM tasks")) return { rows: [{ team_id: TEAM_ID }] };
    // Whether the chat's creator may open the video project: a member outside any group, so yes.
    if (sql.includes("viewer_scope") && sql.includes("FROM video_projects vp"))
      return { rows: [{ created_by: TEAM_ID, team_role: "member", user_role: "user", viewer_scope: "team" }] };
    if (sql.includes("SELECT team_id FROM projects")) return { rows: [{ team_id: TEAM_ID }] };
    if (sql.includes("SELECT team_id FROM video_projects")) return { rows: [{ team_id: TEAM_ID }] };
    if (sql.includes("INSERT INTO video_generation_jobs")) return { rows: [{ id: SHOT_ID }] };
    if (sql.includes("SELECT j.status")) {
      return {
        rows: [
          {
            status: "completed",
            error: null,
            result_file_id: "canonical-file-1",
            path: "shots/shot.mp4",
            size_bytes: 12,
          },
        ],
      };
    }
    if (sql.includes("JOIN agent_messages")) return { rows: [{ exists: 1 }] };
    // Matches `SELECT graph_revision, excluded_video_models, final_export_asset_id
    // FROM video_projects ...` — column-order-resilient so adding projection
    // columns doesn't silently drop the mock to the throw branch (→ 500).
    if (sql.includes("graph_revision") && sql.includes("FROM video_projects"))
      return { rows: [{ graph_revision: 3, excluded_video_models: [], final_export_asset_id: null }] };
    if (sql.includes("FROM video_graph_nodes")) return { rows: [] };
    if (sql.includes("FROM video_graph_edges")) return { rows: [] };
    if (sql.includes("FROM video_assets")) return { rows: [] };
    if (sql.includes("FROM video_generation_jobs")) return { rows: [] };
    throw new Error(`unexpected query: ${sql}`);
  };
  return {
    query,
    connect: async () => ({ query, release: () => {} }),
  } as unknown as PgPool;
}

describe("Video Studio sandbox broker", () => {
  test("canonical task advertises and routes only video_generate_shot", async () => {
    const token = issueSandboxToken("video-studio-canonical", SESSION_ID);
    const pool = inspectPool(undefined, CANONICAL_PROJECT_ID);
    try {
      const listed = await handleVideoStudioProxy(
        request(token, { action: VIDEO_STUDIO_LIST_TOOLS_ACTION, input: {} }),
        {
          pool,
          rateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0 }) },
        },
      );
      expect(listed.status).toBe(200);
      expect(await listed.json()).toEqual({ tools: [CANONICAL_VIDEO_GENERATE_TOOL_NAME] });

      const generated = await handleVideoStudioProxy(
        request(token, {
          action: CANONICAL_VIDEO_GENERATE_TOOL_NAME,
          input: { prompt: "A sunrise over the ocean", shot_id: SHOT_ID },
        }),
        { pool, rateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0 }) } },
      );
      expect(generated.status).toBe(200);
      const generatedBody = (await generated.json()) as Record<string, unknown>;
      expect(generatedBody).toMatchObject({
        shot_id: SHOT_ID,
        file_path: `video/assets/shots/shot/take-${SHOT_ID}.mp4`,
        file_id: TEAM_ID,
        job_id: SHOT_ID,
      });
      expect((generatedBody.composition_hint as { path?: string } | undefined)?.path).toBe("video/composition.json");
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("a video still generating answers before Cloudflare's 100 s cut and names the job to call again with", async () => {
    const token = issueSandboxToken("video-studio-canonical-slow", SESSION_ID);
    const base = inspectPool(undefined, CANONICAL_PROJECT_ID);
    const pool = {
      ...base,
      query: (sql: string, params?: unknown[]) =>
        sql.includes("SELECT j.status")
          ? Promise.resolve({ rows: [{ status: "running", error: null }] })
          : base.query(sql, params),
    } as unknown as PgPool;
    // Every clock read moves 20 s on: a broker that waited past ~100 s would
    // poll for many real seconds and miss the test timeout.
    let clock = Date.now();
    const now = spyOn(Date, "now").mockImplementation(() => {
      clock += 20_000;
      return clock;
    });
    try {
      const answered = await handleVideoStudioProxy(
        request(token, { action: CANONICAL_VIDEO_GENERATE_TOOL_NAME, input: { prompt: "A slow sunrise" } }),
        { pool, rateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0 }) } },
      );
      expect(answered.status).toBe(409);
      const body = (await answered.json()) as { code?: string; message?: string };
      expect(body.code).toBe(VIDEO_GENERATION_STILL_RUNNING_CODE);
      // The fake queues every job as SHOT_ID: the answer names that job to collect.
      expect(body.message).toContain(`call this tool again with shot_id "${SHOT_ID}"`);
    } finally {
      now.mockRestore();
      revokeSandboxToken(token);
    }
  }, 5_000);

  test("canonical task rejects legacy actions", async () => {
    const token = issueSandboxToken("video-studio-canonical-legacy", SESSION_ID);
    try {
      const response = await handleVideoStudioProxy(
        request(token, {
          action: VIDEO_STUDIO_TOOL_NAMES.inspectProject,
          input: { video_project_id: VIDEO_PROJECT_ID },
        }),
        {
          pool: inspectPool(undefined, CANONICAL_PROJECT_ID),
          rateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0 }) },
        },
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid action" });
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("legacy task advertises and admits legacy tools while rejecting the canonical action", async () => {
    const token = issueSandboxToken("video-studio-legacy", SESSION_ID);
    const pool = inspectPool();
    try {
      const listed = await handleVideoStudioProxy(
        request(token, { action: VIDEO_STUDIO_LIST_TOOLS_ACTION, input: {} }),
        {
          pool,
          rateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0 }) },
        },
      );
      expect(await listed.json()).toEqual({ tools: Object.values(VIDEO_STUDIO_TOOL_NAMES) });

      const legacy = await handleVideoStudioProxy(
        request(token, {
          action: VIDEO_STUDIO_TOOL_NAMES.inspectProject,
          input: { video_project_id: VIDEO_PROJECT_ID },
        }),
        { pool, rateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0 }) } },
      );
      expect(legacy.status).toBe(200);

      const canonical = await handleVideoStudioProxy(
        request(token, { action: CANONICAL_VIDEO_GENERATE_TOOL_NAME, input: { prompt: "A sunrise" } }),
        { pool, rateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0 }) } },
      );
      expect(canonical.status).toBe(400);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("canonical action returns the friendly NULL-project refusal through the proxy", async () => {
    const token = issueSandboxToken("video-studio-null-project", SESSION_ID);
    try {
      const response = await handleVideoStudioProxy(
        request(token, { action: CANONICAL_VIDEO_GENERATE_TOOL_NAME, input: { prompt: "A sunrise" } }),
        { pool: inspectPool(), rateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0 }) } },
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: "WorkerError",
        message: "This chat has no project; video generation works inside a project",
        code: "VIDEO_PROJECT_REQUIRED",
      });
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("rejects missing and unscoped sandbox tokens before tool execution", async () => {
    expect(
      (
        await handleVideoStudioProxy(
          request(null, {
            action: VIDEO_STUDIO_TOOL_NAMES.inspectProject,
            input: { video_project_id: VIDEO_PROJECT_ID },
          }),
          { pool: inspectPool() },
        )
      ).status,
    ).toBe(401);

    const token = issueSandboxToken("video-studio-unscoped");
    try {
      expect(
        (
          await handleVideoStudioProxy(
            request(token, {
              action: VIDEO_STUDIO_TOOL_NAMES.inspectProject,
              input: { video_project_id: VIDEO_PROJECT_ID },
            }),
            { pool: inspectPool() },
          )
        ).status,
      ).toBe(403);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("derives the task from token scope and ignores caller-supplied task ids", async () => {
    const token = issueSandboxToken("video-studio-scoped", SESSION_ID);
    try {
      const response = await handleVideoStudioProxy(
        request(token, {
          action: VIDEO_STUDIO_TOOL_NAMES.inspectProject,
          task_id: "99999999-9999-4999-8999-999999999999",
          input: { video_project_id: VIDEO_PROJECT_ID },
        }),
        {
          pool: inspectPool((value) => expect(value).toBe(SESSION_ID)),
          rateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0 }) },
        },
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        video_project_id: VIDEO_PROJECT_ID,
        current_revision: 3,
        nodes: [],
        edges: [],
      });
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("rejects unknown actions at the broker boundary", async () => {
    const token = issueSandboxToken("video-studio-invalid-action", SESSION_ID);
    try {
      const response = await handleVideoStudioProxy(request(token, { action: "generate_expensive_video", input: {} }), {
        pool: inspectPool(),
        rateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0 }) },
      });
      expect(response.status).toBe(400);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("rejects an oversized JSON body before parsing it", async () => {
    const token = issueSandboxToken("video-studio-oversized-body", SESSION_ID);
    try {
      const deps = {
        pool: inspectPool(),
        rateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0 }) },
      };
      const oversized = { action: VIDEO_STUDIO_LIST_TOOLS_ACTION, padding: "x".repeat(300 * 1024) };
      const streamed = await handleVideoStudioProxy(request(token, oversized), deps);
      expect(streamed.status).toBe(413);
      expect(await streamed.json()).toEqual({ error: "request body too large" });

      const declared = new Request(`https://worker.example.com${VIDEO_STUDIO_PROXY_PREFIX}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(512 * 1024),
          Authorization: `Bearer ${token}`,
          ...runtimeProxySessionHeaders(SESSION_ID),
        },
        body: JSON.stringify({ action: VIDEO_STUDIO_LIST_TOOLS_ACTION }),
      });
      expect((await handleVideoStudioProxy(declared, deps)).status).toBe(413);

      const small = await handleVideoStudioProxy(
        request(token, { action: "generate_expensive_video", input: {} }),
        deps,
      );
      expect(small.status).toBe(400);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("verifies persistent runtime tokens only against the video.studio audience", async () => {
    let seenAudience: string | undefined;
    let seenSessionId: string | undefined;
    const response = await handleVideoStudioProxy(
      request("rt_video-studio-scoped", {
        action: VIDEO_STUDIO_TOOL_NAMES.inspectProject,
        input: { video_project_id: VIDEO_PROJECT_ID },
      }),
      {
        pool: inspectPool((value) => expect(value).toBe(SESSION_ID)),
        rateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0 }) },
        verifyRuntimeToken: async ({ audience, sessionId }) => {
          seenAudience = audience;
          seenSessionId = sessionId;
          return {
            ok: true,
            tokenId: "55555555-6666-4777-8888-999999999999",
            teamId: TEAM_ID,
            serverId: "66666666-7777-4888-8999-aaaaaaaaaaaa",
            projectId: null,
            sessionId: SESSION_ID,
          };
        },
      },
    );

    expect(response.status).toBe(200);
    expect(seenAudience).toBe("video.studio");
    expect(seenSessionId).toBe(SESSION_ID);
  });

  test("rejects a persistent runtime token without an independent session header", async () => {
    let verifierCalled = false;
    const response = await handleVideoStudioProxy(
      new Request(`https://worker.example.com${VIDEO_STUDIO_PROXY_PREFIX}`, {
        method: "POST",
        headers: { Authorization: "Bearer rt_video-studio-scoped", "Content-Type": "application/json" },
        body: JSON.stringify({
          action: VIDEO_STUDIO_TOOL_NAMES.inspectProject,
          input: { video_project_id: VIDEO_PROJECT_ID },
        }),
      }),
      {
        pool: inspectPool(),
        verifyRuntimeToken: async () => {
          verifierCalled = true;
          return { ok: false, reason: "scope_mismatch" };
        },
      },
    );
    expect(response.status).toBe(401);
    expect(verifierCalled).toBe(false);
  });
});
