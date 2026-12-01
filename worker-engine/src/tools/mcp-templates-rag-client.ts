/**
 * In-sandbox `search_templates_rag` client. The real RAG search needs the DB +
 * an embedding key (host-only), so inside the microVM this thin MCP forwards the
 * query to the host `/proxy/templates-rag` broker with the per-sandbox token; the
 * host runs the search and returns the same payload. No DB/embedding deps → it
 * bundles to a standalone file baked into the sandbox snapshot.
 *
 * Per-spawn scope (env set by agent/providers/sandbox-mcp.ts):
 *   TEMPLATES_RAG_BROKER_URL    — host endpoint (https://<host>/proxy/templates-rag)
 *   TEMPLATES_RAG_BROKER_TOKEN  — per-sandbox bearer token
 *   RAG_TEMPLATES_RUN_ID/PHASE/ROLE — forwarded run scope (rate-limit key on host)
 *
 * Run: bun run src/tools/mcp-templates-rag-client.ts
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";
import { createStudioMcpServer } from "@/agent/capabilities/tool-argument-guide.ts";
import { runtimeProxySessionHeaders } from "@/runtime/runtime-wire.ts";
import { isBrokerResponseFailure, parseBrokerResponseBody } from "./broker-response.ts";

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} missing — in-sandbox templates client spawn error`);
  return v;
}

const BROKER_URL = requireEnv("TEMPLATES_RAG_BROKER_URL");
const BROKER_TOKEN = requireEnv("TEMPLATES_RAG_BROKER_TOKEN");
const RUN_ID = requireEnv("RAG_TEMPLATES_RUN_ID");
const PHASE = process.env.RAG_TEMPLATES_PHASE ?? "agent_turn";
const ROLE = process.env.RAG_TEMPLATES_ROLE ?? "agent";
const REQUEST_TIMEOUT_MS = 30_000;

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

/**
 * The host's answer as the agent's tool result. A body that is not JSON — a
 * gateway's HTML error page, whatever its status — is named by the shared
 * boundary rather than forwarded as markup. Exported for unit tests.
 */
export function templatesRagToolResult(
  query: string,
  res: { ok: boolean; status: number; headers: Headers },
  text: string,
): ToolResult {
  const payload = parseBrokerResponseBody(res, text);
  const reason = isBrokerResponseFailure(payload) ? payload.message : null;
  if (!res.ok || reason) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            query,
            results: [],
            error: "templates_broker_unavailable",
            message: reason ?? `templates RAG broker returned ${res.status}: ${text.slice(0, 200)}`,
          }),
        },
      ],
      isError: true,
    };
  }
  // The host payload already carries any RAG-level `error` field; surface it as
  // an MCP error so the agent treats rate-limited/empty the same as host-side.
  return {
    content: [{ type: "text", text }],
    ...((payload as { error?: unknown }).error ? { isError: true } : {}),
  };
}

const server = createStudioMcpServer({ name: "awesomic-templates-rag", version: "1.0.0" });

server.tool(
  "search_templates_rag",
  // Same description (and usage rule) as the host server — the agent sees no difference.
  "Semantic search across curated full-page design templates (landing pages, CRM dashboards, SaaS pricing, agency portfolios, etc.). Returns up to k matches above min_similarity, best match first. " +
    "Keywords: inspiration, examples, layout ideas, similar designs, page structure. " +
    "Use the result as INSPIRATION ONLY — adapt structure and copy to fit the brief; never copy verbatim. Call at most ONCE per role per run when the brief implies a known structural pattern; a third call in the same run is refused as rate-limited. Distinct from the legacy substring search_templates (which lists section blocks for marketer review).",
  {
    query: z
      .string()
      .min(1)
      .max(2000)
      .describe(
        'Plain-language description of what you are building, at most 2000 characters, e.g. "B2B SaaS pricing page with three tiers".',
      ),
    // The host broker clamps k into 1..5, so an out-of-range ask is served, not refused.
    k: z.number().int().optional().describe("How many matches to return. Default 3; at most 5 come back."),
    min_similarity: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe(
        "Cosine similarity threshold from 0 to 1. Default 0.78. Matches below it are dropped, so a high value can return nothing.",
      ),
    kinds: z
      .array(z.string())
      .optional()
      .describe("Filter by template kind (landing | dashboard | pricing | portfolio | other)."),
  },
  async (args) => {
    try {
      const res = await fetch(BROKER_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${BROKER_TOKEN}`,
          ...runtimeProxySessionHeaders(process.env.SOMIC_SESSION_ID),
        },
        body: JSON.stringify({
          query: args.query,
          k: args.k,
          min_similarity: args.min_similarity,
          kinds: args.kinds,
          run_id: RUN_ID,
          phase: PHASE,
          role: ROLE,
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      return templatesRagToolResult(args.query, res, await res.text());
    } catch (err) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              query: args.query,
              results: [],
              error: "templates_broker_unavailable",
              message: `templates RAG broker request failed: ${(err as Error).message}`,
            }),
          },
        ],
        isError: true,
      };
    }
  },
);

if (import.meta.main) {
  const transport = new StdioServerTransport();
  server.connect(transport).catch((err) => {
    console.error("[mcp-templates-rag-client] failed to connect:", err);
    process.exit(1);
  });
  console.error(`[mcp-templates-rag-client] ready run=${RUN_ID} phase=${PHASE} role=${ROLE}`);
}

export { server as mcpTemplatesRagClientServer };
