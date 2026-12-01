import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { instanceDefaults } from "@/shared/instance-defaults.ts";
import { createServer } from "../server.ts";

/** The instance's published-site domain (`<slug>.<domain>`). */
const SITES = instanceDefaults.sitesBaseDomain;

const PUBLIC_AVATAR_USER_ID = "22222222-2222-4222-8222-222222222222";
const ORIGINAL_OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;

describe("server v2 cutover", () => {
  // createServer resolves the templates-RAG embed config at boot and throws without a key.
  // CI runs this file with `--no-env-file`, so it supplies a placeholder; nothing here calls OpenRouter.
  beforeAll(() => {
    process.env.OPENROUTER_API_KEY ??= "test-openrouter-key";
  });

  afterAll(() => {
    if (ORIGINAL_OPENROUTER_API_KEY === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = ORIGINAL_OPENROUTER_API_KEY;
  });

  test("chunk PUT limiter is mounted at authenticated route boundary", async () => {
    const source = await readFile(join(import.meta.dir, "../server.ts"), "utf8");
    expect(source).toContain("withAuth(withAuthenticatedUploadChunkAdmission(uploadChunkPutRateLimiter");
  });

  test("offers unallocated published-site hosts to Site serving before failing closed", async () => {
    const queries: string[] = [];
    const server = createServer({
      pool: {
        query: async (sql: string) => {
          queries.push(sql);
          return { rows: [], rowCount: 0 };
        },
      },
      redis: {},
      eventBus: {},
      eventStore: {},
      port: 0,
    } as never);

    try {
      const response = await server.server.fetch(
        new Request("http://discarded/health", { headers: { host: `demo-abcdefghijklmnop.${SITES}` } }),
      );
      expect(response.status).toBe(404);
      expect(queries.some((sql) => sql.includes("FROM site_domains sd") && sql.includes("site_publish_pages"))).toBe(
        true,
      );

      const nonSiteMethod = await server.server.fetch(
        new Request("http://discarded/health", {
          method: "POST",
          headers: { host: `unknown-published-site.${SITES}` },
        }),
      );
      expect(nonSiteMethod.status).toBe(404);
      expect(nonSiteMethod.headers.get("cache-control")).toBe("no-store");
    } finally {
      server.stop();
    }
  });

  test("wires task deletion to shared task drain and app-runtime cleanup", async () => {
    const source = await readFile(join(import.meta.dir, "../server.ts"), "utf8");

    expect(source).toContain(
      "beginTaskDrain: deps.agentInterruptRegistry?.beginTaskDrain.bind(deps.agentInterruptRegistry)",
    );
    expect(source).toContain("publishSessionStop: (sessionId) => publishAgentStop(deps.redis, sessionId)");
    expect(source).toContain("stopTaskAppRuntime(input, {");
    expect(source).toContain("manager: defaultAgentDevServerManager");
    expect(source).toContain("runtimeServerStore: deps.runtimeServerStore");
  });

  test("wires runner Browser authority to the database-owned session resolver", async () => {
    const source = await readFile(join(import.meta.dir, "../server.ts"), "utf8");
    const listenerSource = await readFile(join(import.meta.dir, "../server-listen.ts"), "utf8");

    expect(source).toContain("createRuntimeBrowseAuthorityResolver(deps.pool)");
    expect(source).toContain("resolveRuntimeBrowseAuthority:");
    expect(source).not.toContain("runtimeServerIdFromRequest");
    expect(listenerSource).toContain('"runtimeTokenStore" | "resolveRuntimeBrowseAuthority"');
  });

  test("wires Vercel app mutations through the dedicated lock and shared domain store", async () => {
    const source = await readFile(join(import.meta.dir, "../server.ts"), "utf8");

    expect(source).toContain('import { withVercelAppTaskLock } from "./routes/vercel-app-task-lock.ts";');
    expect(source).toContain(
      "withVercelAppTaskLock({ pool: deps.devServerOperationLockPool ?? deps.pool, taskId, operation })",
    );
    expect(source.match(/withVercelAppTaskLock: withDedicatedVercelAppTaskLock/g)).toHaveLength(2);
    // Both production doors into the shared lifecycle — the authenticated UI
    // route and the runtime-token broker used by app_runtime MCP — must share
    // the same branded-domain store instance.
    expect(source.match(/^\s+vercelAppDomainStore,$/gm)).toHaveLength(2);

    const mainSource = await readFile(join(import.meta.dir, "../../main.ts"), "utf8");
    expect(mainSource).toContain("devServerOperationLockPool,");
    expect(mainSource).toContain("withVercelAppTaskLock({ pool: devServerOperationLockPool, taskId, operation })");

    const mcpSource = await readFile(join(import.meta.dir, "../../tools/mcp-app-runtime.ts"), "utf8");
    expect(mcpSource).toContain("withVercelAppTaskLock({ pool: getOperationLockPool(), taskId, operation })");
  });

  test("audience-gated OpenRouter host brokers stay mounted when Vercel sandbox is off", async () => {
    const previous = process.env.USE_VERCEL_SANDBOX;
    delete process.env.USE_VERCEL_SANDBOX;
    const server = createServer({
      pool: fakePool(),
      redis: {},
      eventBus: {},
      eventStore: {},
      port: 0,
    } as never);

    try {
      const llm = await server.server.fetch(
        new Request("http://test/proxy/llm-openrouter/api/v1/chat/completions", { method: "POST" }),
      );
      const media = await server.server.fetch(
        new Request("http://test/proxy/openrouter/api/v1/chat/completions", { method: "POST" }),
      );
      expect(llm.status).toBe(401);
      expect(media.status).toBe(401);
    } finally {
      server.stop();
      if (previous === undefined) delete process.env.USE_VERCEL_SANDBOX;
      else process.env.USE_VERCEL_SANDBOX = previous;
    }
  });

  test("legacy v1 agent/run routes are not mounted by default", async () => {
    const server = createServer({
      pool: fakePool(),
      redis: {},
      eventBus: {},
      eventStore: {},
      port: 0,
    } as never);

    try {
      const agent = await server.server.fetch(new Request("http://test/agent", { method: "POST", body: "{}" }));
      const brief = await server.server.fetch(new Request("http://test/brief/chat", { method: "POST", body: "{}" }));
      const run = await server.server.fetch(new Request("http://test/runs/00000000-0000-0000-0000-000000000000"));
      const runComments = await server.server.fetch(
        new Request("http://test/runs/00000000-0000-0000-0000-000000000000/comments"),
      );
      const runFileUsage = await server.server.fetch(
        new Request("http://test/runs/00000000-0000-0000-0000-000000000000/file-usage"),
      );
      const commentSend = await server.server.fetch(
        new Request("http://test/comments/00000000-0000-0000-0000-000000000000/send-as-message", { method: "POST" }),
      );

      expect(agent.status).toBe(404);
      expect(brief.status).toBe(404);
      expect(run.status).toBe(404);
      expect(runComments.status).toBe(404);
      expect(runFileUsage.status).toBe(404);
      expect(commentSend.status).toBe(404);
    } finally {
      server.stop();
    }
  });

  test("legacy v1 agent/run routes are not mounted when legacyRoutes is false", async () => {
    const server = createServer({
      pool: fakePool(),
      redis: {},
      eventBus: {},
      eventStore: {},
      port: 0,
      legacyRoutes: false,
    } as never);

    try {
      const agent = await server.server.fetch(new Request("http://test/agent", { method: "POST", body: "{}" }));
      const brief = await server.server.fetch(new Request("http://test/brief/chat", { method: "POST", body: "{}" }));
      const run = await server.server.fetch(new Request("http://test/runs/00000000-0000-0000-0000-000000000000"));
      const commentPatch = await server.server.fetch(
        new Request("http://test/comments/00000000-0000-0000-0000-000000000000", {
          method: "PATCH",
          body: "{}",
        }),
      );

      expect(agent.status).toBe(404);
      expect(brief.status).toBe(404);
      expect(run.status).toBe(404);
      expect(commentPatch.status).toBe(404);
    } finally {
      server.stop();
    }
  });

  test("v2 task-session lookup is mounted when agent session store is provided", async () => {
    const taskId = "00000000-0000-4000-8000-000000000001";
    const sessionId = "00000000-0000-4000-8000-000000000002";
    const server = createServer({
      pool: fakeAuthPool(),
      redis: {},
      eventBus: {},
      eventStore: {},
      port: 0,
      agentSessionStore: {
        getByTask: async (id: string) =>
          id === taskId
            ? {
                id: sessionId,
                task_id: taskId,
                provider: "claude",
                provider_session_id: null,
                provider_options: {},
                cwd_path: "/tmp/somic-agent-test",
                status: "idle",
                created_at: new Date(),
                updated_at: new Date(),
                last_message_at: null,
              }
            : null,
      },
    } as never);

    try {
      const res = await server.server.fetch(
        new Request(`http://test/agent/tasks/${taskId}/session`, {
          headers: { Authorization: "Bearer test-token" },
        }),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        session_id: sessionId,
        status: "idle",
        compact_requested_at: null,
        provider: "claude",
        model: null,
        requested_effort: null,
        session_skills: [],
        session_spend_usd: null,
        session_sandbox_compute_spend_usd: null,
        stop_requested: false,
        version_count: 0,
        versions: [],
        context_window: { latest_usage: null, latest_compaction: null, observed_context_tokens: null },
        run_counts: {
          message_count: 0,
          tool_count: 0,
          thinking_count: 0,
          file_count: 0,
          through_seq: 0,
          started_at: null,
          ended_at: null,
        },
      });
    } finally {
      server.stop();
    }
  });

  test("v2 agent dev-server route is mounted when agent session store is provided", async () => {
    const sessionId = "00000000-0000-4000-8000-000000000002";
    const server = createServer({
      pool: fakeAuthPool(),
      redis: {},
      eventBus: {},
      eventStore: {},
      port: 0,
      agentSessionStore: {
        getById: async () => null,
      },
    } as never);

    try {
      const res = await server.server.fetch(new Request(`http://test/agent/sessions/${sessionId}/dev-server`));
      expect(res.status).toBe(401);
    } finally {
      server.stop();
    }
  });

  test("v2 task comments and file usage are mounted without legacy routes", async () => {
    const taskId = "00000000-0000-4000-8000-000000000001";
    const server = createServer({
      pool: fakeAuthPool(),
      redis: {},
      eventBus: {},
      eventStore: {},
      port: 0,
      legacyRoutes: false,
    } as never);

    try {
      const headers = { Authorization: "Bearer [REDACTED:Bearer token]" };
      const comments = await server.server.fetch(
        new Request(`http://test/agent/tasks/${taskId}/comments`, { headers }),
      );
      const usage = await server.server.fetch(new Request(`http://test/agent/tasks/${taskId}/file-usage`, { headers }));

      expect(comments.status).toBe(200);
      expect(await comments.json()).toEqual([]);
      expect(usage.status).toBe(200);
      expect(await usage.json()).toEqual([]);
    } finally {
      server.stop();
    }
  });

  test("Slack OAuth callback refuses a browser with no Studio session", async () => {
    const slackEnv = {
      SLACK_MCP_CLIENT_ID: "client.123",
      SLACK_MCP_CLIENT_SECRET: "secret",
      SLACK_MCP_REDIRECT_URI: "https://worker.test/api/mcp/oauth/callback",
      UI_BASE_URL: "https://ui.test",
    };
    const previousEnv = new Map(Object.keys(slackEnv).map((key) => [key, process.env[key]]));
    Object.assign(process.env, slackEnv);
    const server = createServer({
      pool: fakePool(),
      redis: {},
      eventBus: {},
      eventStore: {},
      port: 0,
      requireAuth: true,
    } as never);

    try {
      const res = await server.server.fetch(new Request("http://test/mcp/oauth/callback?state=started&code=unused"));

      expect(res.status).toBe(401);
    } finally {
      server.stop();
      for (const [key, value] of previousEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("public avatar reads bypass the REQUIRE_AUTH route gate", async () => {
    const server = createServer({
      pool: fakePool(),
      redis: {},
      eventBus: {},
      eventStore: {},
      port: 0,
      requireAuth: true,
    } as never);

    try {
      const res = await server.server.fetch(new Request(`http://test/users/${PUBLIC_AVATAR_USER_ID}/avatar?v=1`));

      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("NotFoundError");
    } finally {
      server.stop();
    }
  });

  test("access_token query reaches authenticated SSE routes when REQUIRE_AUTH is enabled", async () => {
    const sessionId = "00000000-0000-4000-8000-000000000003";
    const server = createServer({
      pool: fakeAuthPool(),
      redis: {},
      eventBus: {},
      eventStore: {},
      port: 0,
      requireAuth: true,
      agentSessionStore: {
        getById: async (id: string) =>
          id === sessionId
            ? {
                id: sessionId,
                task_id: "00000000-0000-4000-8000-000000000001",
                provider: "claude",
                provider_session_id: null,
                provider_options: {},
                cwd_path: "/tmp/somic-agent-test",
                status: "idle",
                created_at: new Date(),
                updated_at: new Date(),
                last_message_at: null,
              }
            : null,
        latestSeq: async () => 0,
        loadMessages: async () => [],
      },
      chatEventBus: {
        subscribe: () => () => {},
      },
    } as never);

    try {
      const res = await server.server.fetch(
        new Request(`http://test/agent/sessions/${sessionId}/events?access_token=test-token`),
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/event-stream");
    } finally {
      server.stop();
    }
  });
});

function fakePool() {
  return {
    query: async () => ({ rows: [], rowCount: 0 }),
  };
}

function fakeAuthPool() {
  return {
    query: async (sql: string) => {
      if (sql.includes("SELECT created_by, team_id, project_id, kind, parent_task_id FROM tasks WHERE id = $1")) {
        return { rows: [{ created_by: "user-1", team_id: "team-1" }], rowCount: 1 };
      }
      if (
        sql.includes("FROM agent_task_comments") ||
        sql.includes("FROM agent_file_usage") ||
        sql.includes("FROM skill_usage_events") ||
        sql.includes("FROM agent_messages")
      ) {
        return { rows: [], rowCount: 0 };
      }
      return {
        rows: [
          {
            user_id: "user-1",
            email: "user@example.test",
            name: "User",
            user_role: "user",
            avatar_url: null,
            team_id: "team-1",
            team_name: "Team",
            team_role: "owner",
          },
        ],
        rowCount: 1,
      };
    },
  };
}
