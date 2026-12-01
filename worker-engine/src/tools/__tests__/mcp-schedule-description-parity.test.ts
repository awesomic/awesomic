import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  createScheduleMcpServer,
  SCHEDULE_TOOL_DESCRIPTIONS,
  SCHEDULE_TOOL_NAMES,
} from "@/agent/capabilities/schedule-tool.ts";
import { type ListedTool, listMcpTools } from "./list-mcp-tools.ts";

/**
 * The schedule tools have two servers with one name: Claude's inline server
 * (`agent/capabilities/schedule-tool.ts`) and the stdio server other provider
 * lanes run (`tools/mcp-schedule.ts`). They had drifted: the two copies named
 * different default models and different run-history wording, so an agent's
 * guidance depended on which lane its turn ran on.
 *
 * Both `tools/list` listings are read as a model receives them and compared:
 * tool names, tool descriptions, and every top-level argument's description.
 */

const STDIO_ENTRYPOINT = resolve(import.meta.dir, "../mcp-schedule.ts");

type ToolText = { name: string; description: string | undefined; args: Record<string, string | undefined> };

function toolText(tools: readonly ListedTool[]): ToolText[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    args: Object.fromEntries(
      Object.entries(tool.inputSchema.properties ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([field, property]) => [field, property.description]),
    ),
  }));
}

let workspace = "";
let inlineTools: ListedTool[] = [];
let stdioTools: ListedTool[] = [];

beforeAll(async () => {
  workspace = await mkdtemp(join(tmpdir(), "schedule-parity-"));

  const inline = createScheduleMcpServer(
    { pool: {} as never, service: {} as never, currentMessageId: crypto.randomUUID() },
    { id: crypto.randomUUID(), task_id: crypto.randomUUID() } as never,
    new AbortController().signal,
  ).instance as McpServer;
  inlineTools = await listMcpTools(inline);

  // The stdio server connects on import, so it is listed as the child process it runs as.
  // Its pool opens on the first tool call, so listing needs no database. `--no-env-file`
  // and the empty cwd keep any local `.env` out of the child.
  const client = new Client({ name: "schedule-parity-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--no-env-file", STDIO_ENTRYPOINT],
    cwd: workspace,
    env: {},
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    stdioTools = ((await client.listTools()).tools as ListedTool[]).sort((a, b) => a.name.localeCompare(b.name));
  } finally {
    await client.close();
  }
}, 30_000);

afterAll(async () => {
  if (workspace) await rm(workspace, { recursive: true, force: true });
});

describe("schedule inline and stdio servers describe their tools identically", () => {
  test("both servers list the same six tools", () => {
    const expected = Object.values(SCHEDULE_TOOL_NAMES).sort((a, b) => a.localeCompare(b));
    expect(inlineTools.map((tool) => tool.name)).toEqual(expected);
    expect(stdioTools.map((tool) => tool.name)).toEqual(expected);
  });

  test("tool descriptions and argument descriptions match", () => {
    expect(toolText(stdioTools)).toEqual(toolText(inlineTools));
  });

  test("schedule_create tells the agent each run uses credits and to confirm first", () => {
    const create = inlineTools.find((tool) => tool.name === SCHEDULE_TOOL_NAMES.create);
    expect(create?.description).toBe(SCHEDULE_TOOL_DESCRIPTIONS.create);
    expect(create?.description).toContain("uses credits");
    expect(create?.description).toContain("ALWAYS confirm");
  });
});
