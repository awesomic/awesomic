import { describe, expect, test } from "bun:test";
import { SOMIC_PROJECT_CHATS_MCP_SERVER } from "@/agent/capabilities/project-chats-tool.ts";
import type { AgentSession } from "@/agent/session.ts";
import { runtimeConfigWithProjectChatsTool } from "../agent-runtime-tool-config.ts";

const TASK_ID = "00000000-0000-4000-8000-000000000101";
const MESSAGE_ID = "00000000-0000-4000-8000-000000000102";
const PROJECT_ID = "00000000-0000-4000-8000-000000000103";
const USER_ID = "00000000-0000-4000-8000-000000000104";
const TEAM_ID = "00000000-0000-4000-8000-000000000105";

describe("project chats host MCP wiring", () => {
  test("passes the configured Redis URL to the stdio server", async () => {
    const previousRedisUrl = process.env.REDIS_URL;
    process.env.REDIS_URL = "redis://redis.example:6383";
    const pool = {
      async query(sql: string) {
        if (sql.includes("FROM tasks t")) {
          return {
            rows: [
              {
                user_id: USER_ID,
                user_email: "teammate@example.com",
                user_role: "user",
                user_name: "A teammate",
                team_id: TEAM_ID,
                team_role: "member",
                project_id: PROJECT_ID,
                created_by: USER_ID,
                task_team_id: TEAM_ID,
                title: "Current chat",
                provider: "codex",
                message_created_at: new Date(),
                project_chat_delivery_depth: 0,
              },
            ],
          };
        }
        if (sql.includes("FROM projects")) {
          return { rows: [{ team_id: TEAM_ID, visibility: "team", default_access: "edit", created_by: USER_ID }] };
        }
        if (sql.includes("FROM project_collaborators")) return { rows: [] };
        if (sql.includes("SELECT COUNT(*)::text AS count")) return { rows: [{ count: "1" }] };
        throw new Error(`unexpected query: ${sql}`);
      },
    };
    const session = { id: "00000000-0000-4000-8000-000000000106", task_id: TASK_ID, provider: "codex" } as AgentSession;

    try {
      const result = await runtimeConfigWithProjectChatsTool(
        { provider: "codex", allowedTools: [], mcpServers: {} } as never,
        { pool } as never,
        session,
        MESSAGE_ID,
        new AbortController().signal,
      );
      expect(result.config.mcpServers?.[SOMIC_PROJECT_CHATS_MCP_SERVER]).toMatchObject({
        type: "stdio",
        env: {
          REDIS_URL: "redis://redis.example:6383",
          SOMIC_TASK_ID: TASK_ID,
          SOMIC_MESSAGE_ID: MESSAGE_ID,
        },
      });
    } finally {
      if (previousRedisUrl === undefined) delete process.env.REDIS_URL;
      else process.env.REDIS_URL = previousRedisUrl;
    }
  });
});
