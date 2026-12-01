import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { type ListedTool, listMcpTools } from "./list-mcp-tools.ts";

/**
 * The host Project Files server and its in-sandbox client copy are two servers
 * with one name, and each agent sees only one of them: every Production agent in
 * Vercel Sandbox reads the client copy. Their tool descriptions had already
 * drifted apart, so an agent's guidance depended on where its turn ran.
 *
 * Both `tools/list` listings are read as a model receives them and compared
 * whole: tool names, tool descriptions, and every argument's description.
 */

const HOST_ENTRYPOINT = resolve(import.meta.dir, "../mcp-project-files.ts");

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

const LENT_ENV = ["PROJECT_FILES_BROKER_URL", "SOMIC_TASK_CWD"] as const;
const previousEnv = Object.fromEntries(LENT_ENV.map((key) => [key, process.env[key]]));
let workspace = "";
let hostTools: ListedTool[] = [];
let sandboxTools: ListedTool[] = [];

beforeAll(async () => {
  workspace = await mkdtemp(join(tmpdir(), "project-files-parity-"));

  // The sandbox client reads its broker env at import and connects stdio only as an entrypoint.
  Object.assign(process.env, {
    PROJECT_FILES_BROKER_URL: "http://project-files-broker.test",
    SOMIC_TASK_CWD: workspace,
  });
  const { mcpProjectFilesClientServer } = await import(`../mcp-project-files-client.ts?parity=${Date.now()}`);
  sandboxTools = await listMcpTools(mcpProjectFilesClientServer);

  // The host server connects stdio on import, so it is listed as the child process it runs as.
  // Its pool is opened lazily on the first tool call, so listing needs no database. `--no-env-file`
  // and the empty cwd keep any local `.env` out of the child: only the SDK's default allowlist
  // (HOME, PATH, SHELL, TERM, USER, LOGNAME) reaches it.
  const client = new Client({ name: "project-files-parity-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--no-env-file", HOST_ENTRYPOINT],
    cwd: workspace,
    env: {},
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    hostTools = ((await client.listTools()).tools as ListedTool[]).sort((a, b) => a.name.localeCompare(b.name));
  } finally {
    await client.close();
  }
}, 30_000);

afterAll(async () => {
  // Put the lent variables back as they were, so no other test file inherits or loses them.
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (workspace) await rm(workspace, { recursive: true, force: true });
});

describe("project_files host and sandbox servers describe their tools identically", () => {
  test("both servers list the same thirteen tools", () => {
    expect(hostTools.map((tool) => tool.name)).toEqual(sandboxTools.map((tool) => tool.name));
    expect(hostTools).toHaveLength(13);
  });

  test("tool and argument descriptions are identical, and every tool has one", () => {
    expect(toolText(sandboxTools)).toEqual(toolText(hostTools));
    expect(hostTools.filter((tool) => !tool.description?.trim()).map((tool) => tool.name)).toEqual([]);
  });

  test("every required argument carries a description", () => {
    const undescribed = hostTools.flatMap((tool) =>
      (tool.inputSchema.required ?? [])
        .filter((field) => !tool.inputSchema.properties?.[field]?.description?.trim())
        .map((field) => `${tool.name}.${field}`),
    );
    expect(undescribed).toEqual([]);
  });
});
