import { describe, expect, test } from "bun:test";
import type { AgentRuntimeCapabilityConfig } from "@/agent/capabilities/runtime-config.ts";
import type { ResolvedRuntimeMcpBinding } from "@/agent/mcp-bindings.ts";
import { attachProjectFigmaToolForTask } from "../figma-runtime.ts";

const TASK_ID = "00000000-0000-4000-8000-0000000000bb";
const TEAM_ID = "00000000-0000-4000-8000-0000000000dd";
const PROJECT_ID = "00000000-0000-4000-8000-0000000000ee";
const USER_ID = "00000000-0000-4000-8000-0000000000ff";

const baseConfig: AgentRuntimeCapabilityConfig = {
  provider: "codex",
  allowedTools: ["Read"],
  mcpServers: {
    browser: { type: "stdio", command: "bun", args: ["run", "browser.ts"] },
  },
  settingSources: ["project"],
  permissionMode: "acceptEdits",
};

const figmaBinding: ResolvedRuntimeMcpBinding = {
  bindingId: "11111111-1111-4111-8111-111111111111",
  installationId: "22222222-2222-4222-8222-222222222222",
  serverId: "33333333-3333-4333-8333-333333333333",
  versionId: "44444444-4444-4444-8444-444444444444",
  slug: "figma",
  serverKey: "tool_figma",
  sourceScope: "project_available",
};

const docsBinding: ResolvedRuntimeMcpBinding = {
  ...figmaBinding,
  slug: "docs",
  serverKey: "tool_docs",
};

const SESSION_ID = "00000000-0000-4000-8000-0000000000aa";
const MESSAGE_ID = "00000000-0000-4000-8000-0000000000cc";
const TURN = { taskId: TASK_ID, sessionId: SESSION_ID, messageId: MESSAGE_ID };

/**
 * Answers the three reads the Figma attach makes: the task's scope, the turn's
 * persisted user message (whose `author` is the actor), and that user's roles.
 */
function poolWithTask(row: Record<string, unknown> | null, authorId: string | null = USER_ID) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  return {
    calls,
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (/FROM agent_messages/.test(sql)) {
        return {
          rows: [
            {
              id: MESSAGE_ID,
              session_id: SESSION_ID,
              task_id: TASK_ID,
              role: "user",
              message_type: "message",
              content: {
                type: "message",
                role: "user",
                text: "Pull the hero frame",
                ...(authorId ? { author: { id: authorId, email: "a@example.test", name: "A" } } : {}),
              },
            },
          ],
        };
      }
      if (/FROM users u/.test(sql)) return { rows: [{ user_role: "user", team_role: "member" }] };
      return { rows: row ? [row] : [] };
    },
  };
}

describe("attachProjectFigmaToolForTask", () => {
  test("leaves runtime config untouched before querying when no Figma Tool binding is present", async () => {
    const pool = poolWithTask({
      task_id: TASK_ID,
      team_id: TEAM_ID,
      project_id: PROJECT_ID,
    });

    const config = await attachProjectFigmaToolForTask(pool as never, TURN, baseConfig, {
      workerRoot: "/srv/worker-engine",
      bindings: [docsBinding],
      resolveToken: async () => {
        throw new Error("should not resolve token");
      },
    });

    expect(config).toBe(baseConfig);
    expect(pool.calls).toHaveLength(0);
  });

  test("exposes the OAuth-backed Figma Tool to the agent with passthrough env", async () => {
    const pool = poolWithTask({
      task_id: TASK_ID,
      team_id: TEAM_ID,
      project_id: PROJECT_ID,
    });

    const config = await attachProjectFigmaToolForTask(pool as never, TURN, baseConfig, {
      workerRoot: "/srv/worker-engine",
      env: {
        DATABASE_URL: "postgresql://worker:secret@db/app",
        REDIS_URL: "redis://redis:6379",
        FIGMA_PAT_ENC_KEY: "0".repeat(64),
        FIGMA_ASSET_STORE_ROOT: "/var/lib/somic/figma-assets",
      },
      bindings: [figmaBinding],
      resolveToken: async () => ({ token: "figma-oauth-token", authKind: "oauth", source: "tool_oauth" }),
    });

    expect(config).not.toBe(baseConfig);
    expect(config.allowedTools).toEqual(
      expect.arrayContaining([
        "mcp__figma__figma_list_frames",
        "mcp__figma__figma_get_file",
        "mcp__figma__figma_export_frame",
      ]),
    );
    expect(config.mcpServers?.figma).toMatchObject({
      type: "stdio",
      command: "bun",
      args: ["run", "/srv/worker-engine/src/tools/mcp-figma.ts"],
      alwaysLoad: true,
      env: {
        FIGMA_PROJECT_ID: PROJECT_ID,
        FIGMA_TEAM_ID: TEAM_ID,
        FIGMA_ACTOR_USER_ID: USER_ID,
        FIGMA_OAUTH_TOKEN: "figma-oauth-token",
        DATABASE_URL: "postgresql://worker:secret@db/app",
        REDIS_URL: "redis://redis:6379",
        FIGMA_PAT_ENC_KEY: "0".repeat(64),
        FIGMA_ASSET_STORE_ROOT: "/var/lib/somic/figma-assets",
      },
    });
    // The per-task vendor presence probe is gone: the queries are the task
    // scope row and the turn's author. Credential checks live in the generic
    // binding resolution.
    for (const call of pool.calls) {
      expect(call.sql).not.toContain("figma_oauth_tokens");
      expect(call.sql).not.toContain("mcp_installation_secrets");
    }
    expect(pool.calls[0]?.params).toEqual([TASK_ID]);
  });

  test("attaches without FIGMA_OAUTH_TOKEN when no Figma connection resolves", async () => {
    const pool = poolWithTask({
      task_id: TASK_ID,
      team_id: TEAM_ID,
      project_id: PROJECT_ID,
    });

    const config = await attachProjectFigmaToolForTask(pool as never, TURN, baseConfig, {
      workerRoot: "/srv/worker-engine",
      resolveToken: async () => null,
    });

    expect(config).not.toBe(baseConfig);
    const env = (config.mcpServers?.figma as { env?: Record<string, string> })?.env ?? {};
    expect(env).not.toHaveProperty("FIGMA_OAUTH_TOKEN");
    expect(env.FIGMA_TEAM_ID).toBe(TEAM_ID);
  });

  test("still attaches when token resolution throws — tools surface the missing credential", async () => {
    const pool = poolWithTask({
      task_id: TASK_ID,
      team_id: TEAM_ID,
      project_id: PROJECT_ID,
    });

    const config = await attachProjectFigmaToolForTask(pool as never, TURN, baseConfig, {
      workerRoot: "/srv/worker-engine",
      resolveToken: async () => {
        throw new Error("figma oauth refresh failed");
      },
    });

    expect(config).not.toBe(baseConfig);
    const env = (config.mcpServers?.figma as { env?: Record<string, string> })?.env ?? {};
    expect(env).not.toHaveProperty("FIGMA_OAUTH_TOKEN");
  });

  test("leaves runtime config untouched without project, team, or actor scope", async () => {
    const pool = poolWithTask({
      task_id: TASK_ID,
      team_id: TEAM_ID,
      project_id: null,
    });

    const config = await attachProjectFigmaToolForTask(pool as never, TURN, baseConfig, {
      workerRoot: "/srv/worker-engine",
    });

    expect(config).toBe(baseConfig);
    expect(config.mcpServers).not.toHaveProperty("figma");
  });

  test("leaves runtime config untouched when the task row is missing", async () => {
    const pool = poolWithTask(null);

    const config = await attachProjectFigmaToolForTask(pool as never, TURN, baseConfig, {
      workerRoot: "/srv/worker-engine",
      resolveToken: async () => {
        throw new Error("should not resolve token");
      },
    });

    expect(config).toBe(baseConfig);
  });

  test("a teammate's turn uses the teammate's Figma grant, never the chat creator's", async () => {
    const teammate = "00000000-0000-4000-8000-000000000011";
    const pool = poolWithTask({ task_id: TASK_ID, team_id: TEAM_ID, project_id: PROJECT_ID }, teammate);
    const asked: Array<string | null | undefined> = [];

    const config = await attachProjectFigmaToolForTask(pool as never, TURN, baseConfig, {
      workerRoot: "/srv/worker-engine",
      bindings: [figmaBinding],
      resolveToken: async (_pool, input) => {
        asked.push(input.actorUserId);
        return { token: "teammate-figma-token", authKind: "oauth", source: "user_oauth" };
      },
    });

    expect(asked).toEqual([teammate]);
    const env = (config.mcpServers?.figma as { env?: Record<string, string> })?.env ?? {};
    expect(env.FIGMA_ACTOR_USER_ID).toBe(teammate);
  });

  test("leaves runtime config untouched when the turn has no signed-in author", async () => {
    const pool = poolWithTask({ task_id: TASK_ID, team_id: TEAM_ID, project_id: PROJECT_ID }, null);

    const config = await attachProjectFigmaToolForTask(pool as never, TURN, baseConfig, {
      workerRoot: "/srv/worker-engine",
      bindings: [figmaBinding],
      resolveToken: async () => {
        throw new Error("should not resolve token");
      },
    });

    expect(config).toBe(baseConfig);
  });
});
