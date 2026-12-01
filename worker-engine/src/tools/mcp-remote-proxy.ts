/**
 * First-party stdio proxy for installed remote MCP servers.
 *
 * Codex has been unreliable with direct Streamable HTTP MCP registration in
 * production, while stdio MCP is already the stable path for Awesomic Studio's
 * built-in Codex tools. This process bridges stdio <-> Streamable HTTP and filters
 * the remote tool list to Awesomic Studio-approved tool names for the turn.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  type CallToolRequest,
  CallToolRequestSchema,
  type CallToolResult,
  CallToolResultSchema,
  type ListToolsRequest,
  ListToolsRequestSchema,
  type ListToolsResult,
  ListToolsResultSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { createPinnedRemoteMcpFetch, type RemoteMcpProbeNetworkDeps } from "@/agent/mcp-remote-probe.ts";
import { PROJECT_VM_SESSION_CEILING_MS } from "@/sandbox/timeout-deadline.ts";
import { validateRemoteMcpUrl } from "@/security/egress-policy.ts";

/** Setup (connect, tools/list) fails fast on a dead URL; a tool call runs to the session ceiling. */
const DEFAULT_REMOTE_MCP_TIMEOUT_MS = 30_000;
const HEADER_NAME_TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

type Env = Record<string, string | undefined>;

export function remoteMcpHeadersFromEnv(env: Env): Record<string, string> {
  const refs = parseStringRecord(env.SOMIC_REMOTE_MCP_HEADER_ENV_JSON);
  const headers: Record<string, string> = {};
  for (const [header, envName] of Object.entries(refs)) {
    if (!HEADER_NAME_TOKEN.test(header)) continue;
    const value = env[envName];
    if (typeof value === "string" && value.length > 0) headers[header] = value;
  }
  return headers;
}

export function remoteMcpAllowedToolsFromEnv(env: Env): Set<string> {
  const raw = safeJson(env.SOMIC_REMOTE_MCP_ALLOWED_TOOLS_JSON);
  if (!Array.isArray(raw)) return new Set();
  return new Set(raw.filter((item): item is string => typeof item === "string" && item.length > 0));
}

export function filterAllowedTools(result: ListToolsResult, allowedTools: ReadonlySet<string>): ListToolsResult {
  return {
    ...result,
    tools: result.tools.filter((tool) => allowedTools.has(tool.name)),
  };
}

export function unapprovedToolCallResult(toolName: string): CallToolResult {
  return {
    content: [{ type: "text", text: `Tool ${toolName} is not approved for this Somic turn.` }],
    isError: true,
  };
}

export class RemoteMcpProxy {
  private client: Client | null = null;
  private transport: StreamableHTTPClientTransport | null = null;
  private readonly lifetime = new AbortController();

  constructor(
    private readonly endpointUrl: string,
    private readonly headers: Record<string, string>,
    private readonly timeoutMs: number,
    private readonly networkDeps: RemoteMcpProbeNetworkDeps = {},
  ) {}

  async listTools(params: ListToolsRequest["params"]): Promise<ListToolsResult> {
    const client = await this.connect();
    return client.request({ method: "tools/list", params: params ?? {} }, ListToolsResultSchema, {
      timeout: this.timeoutMs,
      maxTotalTimeout: this.timeoutMs,
    });
  }

  async callTool(params: CallToolRequest["params"]): Promise<CallToolResult> {
    const client = await this.connect();
    return client.request({ method: "tools/call", params }, CallToolResultSchema, {
      timeout: PROJECT_VM_SESSION_CEILING_MS,
      maxTotalTimeout: PROJECT_VM_SESSION_CEILING_MS,
    });
  }

  async close(): Promise<void> {
    this.lifetime.abort();
    await this.transport?.close().catch(() => undefined);
    this.client = null;
    this.transport = null;
  }

  private async connect(): Promise<Client> {
    if (this.client) return this.client;

    const client = new Client({ name: "somic-remote-mcp-proxy", version: "1.0.0" });
    // This bridge runs on the worker host, outside the Vercel Sandbox subnet
    // denies, so it pins the validated address and refuses redirects exactly
    // like the registration probe.
    const fetch = await createPinnedRemoteMcpFetch(this.endpointUrl, this.lifetime.signal, this.networkDeps);
    const transport = new StreamableHTTPClientTransport(new URL(this.endpointUrl), {
      fetch,
      requestInit: {
        headers: {
          ...this.headers,
          "User-Agent": "Awesomic-Studio-Remote-MCP-Proxy/1.0",
        },
      },
    });
    await client.connect(transport, { timeout: this.timeoutMs, maxTotalTimeout: this.timeoutMs });
    this.client = client;
    this.transport = transport;
    return client;
  }
}

function parseStringRecord(raw: string | undefined): Record<string, string> {
  const parsed = safeJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string" && value.length > 0) out[key] = value;
  }
  return out;
}

function safeJson(raw: string | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function remoteEndpointFromEnv(env: Env): string {
  const endpoint = env.SOMIC_REMOTE_MCP_ENDPOINT_URL;
  if (!endpoint) throw new Error("SOMIC_REMOTE_MCP_ENDPOINT_URL is required");
  const egress = validateRemoteMcpUrl(endpoint);
  if (!egress.ok) throw new Error(`remote MCP endpoint blocked: ${egress.reason ?? "invalid endpoint"}`);
  return endpoint;
}

function timeoutFromEnv(env: Env): number {
  const raw = Number(env.SOMIC_REMOTE_MCP_TIMEOUT_MS ?? DEFAULT_REMOTE_MCP_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_REMOTE_MCP_TIMEOUT_MS;
}

async function main(): Promise<void> {
  const endpoint = remoteEndpointFromEnv(process.env);
  const allowedTools = remoteMcpAllowedToolsFromEnv(process.env);
  const proxy = new RemoteMcpProxy(endpoint, remoteMcpHeadersFromEnv(process.env), timeoutFromEnv(process.env));
  const server = new Server({ name: "somic-remote-mcp-proxy", version: "1.0.0" }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async (request) =>
    filterAllowedTools(await proxy.listTools(request.params), allowedTools),
  );
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (!allowedTools.has(request.params.name)) {
      return unapprovedToolCallResult(request.params.name);
    }
    return proxy.callTool(request.params);
  });

  const shutdown = () => {
    void proxy.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  await server.connect(new StdioServerTransport());
  console.error("MCP Remote proxy started on stdio");
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error("Failed to start MCP Remote proxy:", error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
