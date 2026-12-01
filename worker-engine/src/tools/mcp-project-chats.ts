/**
 * MCP Project Chats Tool Server.
 * Provides the project_chats tools to providers that need a stdio MCP process
 * (host Codex/OpenCode). Handler logic stays in
 * agent/capabilities/project-chats-tool.ts.
 *
 * Run: bun run src/tools/mcp-project-chats.ts
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import Redis from "ioredis";
import pg from "pg";
import { z } from "zod/v4";
import {
  createProjectChatsHandlers,
  PROJECT_CHATS_CREATE_SCHEMA,
  PROJECT_CHATS_LIST_SCHEMA,
  PROJECT_CHATS_POST_SCHEMA,
  PROJECT_CHATS_READ_SCHEMA,
  PROJECT_CHATS_RENAME_SCHEMA,
  PROJECT_CHATS_TOOL_DESCRIPTIONS,
  PROJECT_CHATS_TOOL_NAMES,
} from "@/agent/capabilities/project-chats-tool.ts";
import { createStudioMcpServer } from "@/agent/capabilities/tool-argument-guide.ts";
import { createAgentSessionStore } from "@/agent/session.ts";
import type { PgPool } from "@/db/pool.ts";
import { PROJECT_CHATS_ARCHIVE_MAX } from "@/projects/project-chats.ts";
import { type AgentTurnJobPayload, enqueueAgentTurn } from "@/queue/agent-worker.ts";
import { createQueueManager } from "@/queue/queue-manager.ts";

const { Pool } = pg;

// Keep read-only tools usable when Redis is unavailable; the queue connection
// is opened lazily when `post_message` actually dispatches a turn.
const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  lazyConnect: true,
  maxRetriesPerRequest: 2,
});
const queue = createQueueManager(redis, {
  global_max_active: Number(process.env.WORKER_CONCURRENCY ?? 4),
  poll_interval_ms: 1000,
});

const server = createStudioMcpServer({
  name: "awesomic-project-chats",
  version: "1.0.0",
});

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
let pool: PgPool | null = null;
let handlers: ReturnType<typeof createProjectChatsHandlers> | null = null;

function projectChatsHandlers() {
  if (handlers) return handlers;
  const databaseUrl = process.env.DATABASE_URL;
  const taskId = process.env.SOMIC_TASK_ID;
  const currentMessageId = process.env.SOMIC_MESSAGE_ID;
  if (!databaseUrl) throw new Error("DATABASE_URL is required for project chats tools");
  if (!taskId) throw new Error("SOMIC_TASK_ID is required for project chats tools");
  if (!currentMessageId) throw new Error("SOMIC_MESSAGE_ID is required for project chats tools");

  pool ??= new Pool({
    connectionString: databaseUrl,
    max: 2,
    idleTimeoutMillis: 5_000,
    connectionTimeoutMillis: 5_000,
  });
  handlers = createProjectChatsHandlers(
    {
      pool,
      store: createAgentSessionStore(pool),
      queue: {
        enqueueAgentTurn: (input) => enqueueAgentTurn(queue, input as unknown as AgentTurnJobPayload),
      },
      currentMessageId,
    },
    { task_id: taskId },
  );
  return handlers;
}

async function runTool(fn: (h: ReturnType<typeof projectChatsHandlers>) => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn(projectChatsHandlers());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
  }
}

server.tool(PROJECT_CHATS_TOOL_NAMES.list, PROJECT_CHATS_TOOL_DESCRIPTIONS.list, PROJECT_CHATS_LIST_SCHEMA, (args) =>
  runTool((h) => h.list(args)),
);

server.tool(PROJECT_CHATS_TOOL_NAMES.read, PROJECT_CHATS_TOOL_DESCRIPTIONS.read, PROJECT_CHATS_READ_SCHEMA, (args) =>
  runTool((h) => h.read(args)),
);

server.tool(
  PROJECT_CHATS_TOOL_NAMES.archive,
  PROJECT_CHATS_TOOL_DESCRIPTIONS.archive,
  { chat_ids: z.array(z.string().uuid()).min(1).max(PROJECT_CHATS_ARCHIVE_MAX) },
  (args) => runTool((h) => h.archive(args)),
);

server.tool(PROJECT_CHATS_TOOL_NAMES.post, PROJECT_CHATS_TOOL_DESCRIPTIONS.post, PROJECT_CHATS_POST_SCHEMA, (args) =>
  runTool((h) => h.post(args)),
);

server.tool(
  PROJECT_CHATS_TOOL_NAMES.create,
  PROJECT_CHATS_TOOL_DESCRIPTIONS.create,
  PROJECT_CHATS_CREATE_SCHEMA,
  (args) => runTool((h) => h.create(args)),
);

server.tool(
  PROJECT_CHATS_TOOL_NAMES.rename,
  PROJECT_CHATS_TOOL_DESCRIPTIONS.rename,
  PROJECT_CHATS_RENAME_SCHEMA,
  (args) => runTool((h) => h.rename(args)),
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("MCP Project Chats server started on stdio");
}

process.once("SIGINT", () => {
  void pool?.end().finally(() => process.exit(0));
});
process.once("SIGTERM", () => {
  void pool?.end().finally(() => process.exit(0));
});

main().catch((error: unknown) => {
  console.error("Failed to start MCP Project Chats server:", error);
  process.exit(1);
});
