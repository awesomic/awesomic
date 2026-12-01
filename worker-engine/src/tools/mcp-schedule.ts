/**
 * MCP Schedule Tool Server.
 * Provides schedule_* tools to providers that need a stdio MCP process
 * (notably Codex). Handler logic stays in agent/capabilities/schedule-tool.ts
 * so Claude's inline MCP and this stdio MCP share one scheduling data layer.
 *
 * Run: bun run src/tools/mcp-schedule.ts
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import pg from "pg";
import { z } from "zod/v4";
import {
  createScheduleHandlers,
  SCHEDULE_ARGUMENT_DESCRIPTIONS,
  SCHEDULE_TOOL_DESCRIPTIONS,
  SCHEDULE_TOOL_NAMES,
  scheduleToolErrorText,
} from "@/agent/capabilities/schedule-tool.ts";
import { createStudioMcpServer } from "@/agent/capabilities/tool-argument-guide.ts";
import type { PgPool } from "@/db/pool.ts";
import { SCHEDULE_PROVIDERS_ENUM } from "@/scheduling/model-config.ts";
import { createSchedulingStore } from "@/scheduling/scheduling-service.ts";

const { Pool } = pg;

const server = createStudioMcpServer({
  name: "awesomic-schedule",
  version: "1.0.0",
});

const recurrenceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("once"), runAt: z.string().describe("ISO 8601 datetime") }),
  z.object({ kind: z.literal("interval"), everyMinutes: z.number().int().positive().describe("min 15") }),
  z.object({ kind: z.literal("daily"), hour: z.number().int(), minute: z.number().int() }),
  z.object({
    kind: z.literal("weekly"),
    days: z.array(z.number().int()).describe("0=Sun .. 6=Sat"),
    hour: z.number().int(),
    minute: z.number().int(),
  }),
  z.object({ kind: z.literal("monthly"), day: z.number().int(), hour: z.number().int(), minute: z.number().int() }),
  z.object({
    kind: z.literal("cron"),
    expression: z
      .string()
      .min(1)
      .max(120)
      .describe(
        "standard 5-field cron 'minute hour day-of-month month day-of-week' in `timezone`, e.g. '0 9 * * 1-5'; runs at least 15 min apart",
      ),
  }),
]);

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
let pool: PgPool | null = null;

function text(body: string, isError = false): ToolResult {
  return { content: [{ type: "text", text: body }], ...(isError ? { isError: true } : {}) };
}

function scheduleHandlers() {
  const databaseUrl = process.env.DATABASE_URL;
  const taskId = process.env.SOMIC_TASK_ID;
  const sessionId = process.env.SOMIC_SESSION_ID;
  const currentMessageId = process.env.SOMIC_MESSAGE_ID;
  if (!databaseUrl) throw new Error("DATABASE_URL is required for schedule tools");
  if (!taskId) throw new Error("SOMIC_TASK_ID is required for schedule tools");
  if (!sessionId) throw new Error("SOMIC_SESSION_ID is required for schedule tools");
  if (!currentMessageId) throw new Error("SOMIC_MESSAGE_ID is required for schedule tools");

  pool ??= new Pool({
    connectionString: databaseUrl,
    max: 2,
    idleTimeoutMillis: 5_000,
    connectionTimeoutMillis: 5_000,
  });
  const service = createSchedulingStore(pool);
  return createScheduleHandlers({ pool, service, currentMessageId }, { id: sessionId, task_id: taskId });
}

async function runTool(
  fn: (handlers: ReturnType<typeof scheduleHandlers>) => Promise<ToolResult>,
): Promise<ToolResult> {
  try {
    return await fn(scheduleHandlers());
  } catch (error) {
    // Same renderer as the inline Claude tool, so a refusal reaches Codex with
    // the remedy attached rather than only its headline.
    return text(scheduleToolErrorText(error), true);
  }
}

server.tool(
  SCHEDULE_TOOL_NAMES.create,
  SCHEDULE_TOOL_DESCRIPTIONS.create,
  {
    title: z.string().min(1).max(120),
    prompt: z.string().min(1).max(10_000).describe(SCHEDULE_ARGUMENT_DESCRIPTIONS.prompt),
    recurrence: recurrenceSchema,
    timezone: z.string().optional().describe("IANA timezone, default UTC"),
    maxRuns: z.number().int().positive().optional().describe(SCHEDULE_ARGUMENT_DESCRIPTIONS.maxRuns),
    provider: z.enum(SCHEDULE_PROVIDERS_ENUM).optional(),
    model: z.string().optional().describe(SCHEDULE_ARGUMENT_DESCRIPTIONS.model),
    reasoningEffort: z.enum(["low", "medium", "high", "xhigh"]).optional().describe("default high"),
  },
  (args) => runTool((handlers) => handlers.create(args)),
);

server.tool(
  SCHEDULE_TOOL_NAMES.list,
  SCHEDULE_TOOL_DESCRIPTIONS.list,
  { status: z.enum(["active", "paused", "completed", "archived"]).optional() },
  (args) => runTool((handlers) => handlers.list(args)),
);

server.tool(
  SCHEDULE_TOOL_NAMES.update,
  SCHEDULE_TOOL_DESCRIPTIONS.update,
  {
    id: z.string().describe(SCHEDULE_ARGUMENT_DESCRIPTIONS.id),
    title: z.string().min(1).max(120).optional(),
    prompt: z.string().min(1).max(10_000).optional().describe(SCHEDULE_ARGUMENT_DESCRIPTIONS.newPrompt),
    recurrence: recurrenceSchema.optional(),
    timezone: z.string().optional(),
    maxRuns: z.number().int().positive().optional(),
    provider: z.enum(SCHEDULE_PROVIDERS_ENUM).optional(),
    model: z.string().optional(),
    reasoningEffort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
  },
  (args) => runTool((handlers) => handlers.update(args)),
);

server.tool(
  SCHEDULE_TOOL_NAMES.pause,
  SCHEDULE_TOOL_DESCRIPTIONS.pause,
  { id: z.string().describe(SCHEDULE_ARGUMENT_DESCRIPTIONS.id) },
  (args) => runTool((handlers) => handlers.pause(args)),
);

server.tool(
  SCHEDULE_TOOL_NAMES.delete,
  SCHEDULE_TOOL_DESCRIPTIONS.delete,
  { id: z.string().describe(SCHEDULE_ARGUMENT_DESCRIPTIONS.id) },
  (args) => runTool((handlers) => handlers.delete(args)),
);

server.tool(
  SCHEDULE_TOOL_NAMES.getRuns,
  SCHEDULE_TOOL_DESCRIPTIONS.getRuns,
  {
    id: z.string().describe(SCHEDULE_ARGUMENT_DESCRIPTIONS.id),
    limit: z.number().int().optional().describe(SCHEDULE_ARGUMENT_DESCRIPTIONS.limit),
  },
  (args) => runTool((handlers) => handlers.getRuns(args)),
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("MCP Schedule server started on stdio");
}

process.once("SIGINT", () => {
  void pool?.end().finally(() => process.exit(0));
});
process.once("SIGTERM", () => {
  void pool?.end().finally(() => process.exit(0));
});

main().catch((error: unknown) => {
  console.error("Failed to start MCP Schedule server:", error);
  process.exit(1);
});
