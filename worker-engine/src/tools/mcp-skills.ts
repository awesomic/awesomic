/**
 * MCP Skills Tool Server.
 * Provides skill_* tools to providers that need a stdio MCP process
 * (notably Codex). Handler logic stays in agent/capabilities/skill-tool.ts.
 *
 * Run: bun run src/tools/mcp-skills.ts
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import pg from "pg";
import { z } from "zod/v4";
import {
  createSkillHandlers,
  SKILL_ARGUMENT_DESCRIPTIONS,
  SKILL_TOOL_DESCRIPTIONS,
  SKILL_TOOL_NAMES,
} from "@/agent/capabilities/skill-tool.ts";
import { createStudioMcpServer } from "@/agent/capabilities/tool-argument-guide.ts";
import type { AgentSession } from "@/agent/session.ts";
import type { PgPool } from "@/db/pool.ts";
import { USER_SETTABLE_SKILL_VISIBILITIES } from "@/skills/manual-skills.ts";

const { Pool } = pg;

const server = createStudioMcpServer({
  name: "awesomic-skills",
  version: "1.0.0",
});

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
let pool: PgPool | null = null;

function text(body: string, isError = false): ToolResult {
  return { content: [{ type: "text", text: body }], ...(isError ? { isError: true } : {}) };
}

function skillHandlers() {
  const databaseUrl = process.env.DATABASE_URL;
  const taskId = process.env.SOMIC_TASK_ID;
  const currentMessageId = process.env.SOMIC_MESSAGE_ID;
  if (!databaseUrl) throw new Error("DATABASE_URL is required for skill tools");
  if (!taskId) throw new Error("SOMIC_TASK_ID is required for skill tools");
  if (!currentMessageId) throw new Error("SOMIC_MESSAGE_ID is required for skill tools");

  pool ??= new Pool({
    connectionString: databaseUrl,
    max: 2,
    idleTimeoutMillis: 5_000,
    connectionTimeoutMillis: 5_000,
  });
  const session = {
    id: process.env.SOMIC_SESSION_ID ?? "skills-mcp-session",
    task_id: taskId,
  } as unknown as AgentSession;
  return createSkillHandlers({ pool, currentMessageId }, session);
}

async function runTool(fn: (handlers: ReturnType<typeof skillHandlers>) => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn(skillHandlers());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return text(`Error: ${message}`, true);
  }
}

server.tool(
  SKILL_TOOL_NAMES.create,
  SKILL_TOOL_DESCRIPTIONS.create,
  {
    name: z.string().min(1).max(80),
    description: z.string().min(1).max(500),
    skillMd: z.string().min(1).max(80_000).describe(SKILL_ARGUMENT_DESCRIPTIONS.skillMd),
    visibility: z.enum(USER_SETTABLE_SKILL_VISIBILITIES).optional().describe("default private"),
    category: z.string().min(1).max(80).optional(),
    tags: z.array(z.string().min(1).max(40)).max(12).optional(),
    bindTo: z.enum(["task", "project", "none"]).optional().describe("default task"),
  },
  (args) => runTool((handlers) => handlers.create(args)),
);

server.tool(
  SKILL_TOOL_NAMES.update,
  SKILL_TOOL_DESCRIPTIONS.update,
  {
    skillRef: z.string().min(1).max(120).describe("existing manual skill slug or UUID"),
    skillMd: z.string().min(1).max(80_000).describe(SKILL_ARGUMENT_DESCRIPTIONS.revisedSkillMd),
    name: z.string().min(1).max(80).optional(),
    description: z.string().min(1).max(500).optional(),
    longDescription: z.string().max(2_000).nullable().optional().describe(SKILL_ARGUMENT_DESCRIPTIONS.longDescription),
    visibility: z.enum(USER_SETTABLE_SKILL_VISIBILITIES).optional(),
    category: z.string().min(1).max(80).optional(),
    tags: z.array(z.string().min(1).max(40)).max(12).optional(),
  },
  (args) => runTool((handlers) => handlers.update(args)),
);

server.tool(
  SKILL_TOOL_NAMES.list,
  SKILL_TOOL_DESCRIPTIONS.list,
  {
    q: z.string().max(200).optional().describe("optional name, description, or slug filter"),
  },
  (args) => runTool((handlers) => handlers.list(args)),
);

server.tool(
  SKILL_TOOL_NAMES.read,
  SKILL_TOOL_DESCRIPTIONS.read,
  {
    skillRef: z.string().min(1).max(120).describe("skill slug or UUID"),
  },
  (args) => runTool((handlers) => handlers.read(args)),
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("MCP Skills server started on stdio");
}

process.once("SIGINT", () => {
  void pool?.end().finally(() => process.exit(0));
});
process.once("SIGTERM", () => {
  void pool?.end().finally(() => process.exit(0));
});

main().catch((error: unknown) => {
  console.error("Failed to start MCP Skills server:", error);
  process.exit(1);
});
