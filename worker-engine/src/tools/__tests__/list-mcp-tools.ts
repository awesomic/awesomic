import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/** One input property as an MCP `tools/list` response carries it to a model. */
export type ListedToolProperty = {
  description?: string;
  maximum?: number;
  maxLength?: number;
  maxItems?: number;
  format?: string;
};

/** One tool as an MCP `tools/list` response carries it to a model. */
export type ListedTool = {
  name: string;
  description?: string;
  inputSchema: { required?: string[]; properties?: Record<string, ListedToolProperty> };
};

/**
 * Connects an in-memory client to `server`, reads its `tools/list` — the exact
 * listing every provider hands its model — and closes both ends. Sorted by tool
 * name so two listings compare independently of registration order.
 */
export async function listMcpTools(server: McpServer): Promise<ListedTool[]> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "list-mcp-tools-test", version: "1.0.0" });
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return ((await client.listTools()).tools as ListedTool[]).sort((a, b) => a.name.localeCompare(b.name));
  } finally {
    await client.close();
    await server.close();
  }
}

/**
 * Starts a real stdio MCP server script (`bun run <script>`) with exactly `env`
 * plus PATH, reads its `tools/list`, and stops it. Use it for servers that read
 * their scope once at startup or start at import, where an in-process import
 * would share one module instance across a whole `bun test` run.
 */
export async function listSpawnedMcpTools(script: string, env: Record<string, string>): Promise<ListedTool[]> {
  const client = new Client({ name: "list-spawned-mcp-tools-test", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["run", script],
      env: { PATH: process.env.PATH ?? "", ...env },
    }),
  );
  try {
    return ((await client.listTools()).tools as ListedTool[]).sort((a, b) => a.name.localeCompare(b.name));
  } finally {
    await client.close();
  }
}

/** The env a turn maps onto either project_files server, minus anything a listing never reaches. */
export const PROJECT_FILES_SPAWN_ENV: Readonly<Record<string, string>> = {
  PROJECT_FILES_BROKER_URL: "http://project-files-broker.test",
  PROJECT_FILES_BROKER_TOKEN: "test-token",
  PROJECT_FILES_MUTATION_TOKEN: "mutation-token",
  SOMIC_TASK_CWD: "/tmp/project-files-listing",
};
