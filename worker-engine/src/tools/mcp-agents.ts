/**
 * MCP Agents Tool Server.
 * Provides `run_agent` to providers that need a stdio MCP process (host
 * Codex/OpenCode): the same server definition the in-process and broker lanes
 * mount (`createRunAgentMcpServer`), on a stdio transport. This process never
 * owns a turn: every call crosses Redis to the worker that does
 * (`agent/run-agent/cross-worker.ts`). The turn comes from the server-written
 * env, never from the tool input.
 *
 * Run: bun run src/tools/mcp-agents.ts
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import Redis from "ioredis";
import { createRunAgentMcpServer } from "@/agent/capabilities/run-agent-tool.ts";
import { createRunAgentCaller } from "@/agent/run-agent/cross-worker.ts";

const sessionId = process.env.SOMIC_SESSION_ID;
const turnMessageId = process.env.SOMIC_MESSAGE_ID;
const turnToken = process.env.SOMIC_RUN_AGENT_TURN_TOKEN;
const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6379";
if (!sessionId) throw new Error("SOMIC_SESSION_ID is required for the agents tool");
if (!turnMessageId) throw new Error("SOMIC_MESSAGE_ID is required for the agents tool");

const caller = createRunAgentCaller({
  publisher: new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 2 }),
  openBlockingClient: () => new Redis(redisUrl, { maxRetriesPerRequest: 2 }),
});

// Each call's own MCP cancellation is the call's signal; the process lives as long as its provider.
const server = createRunAgentMcpServer(
  caller,
  { sessionId, turnMessageId, ...(turnToken ? { turnToken } : {}) },
  new AbortController().signal,
);
await (server.instance as McpServer).connect(new StdioServerTransport());
