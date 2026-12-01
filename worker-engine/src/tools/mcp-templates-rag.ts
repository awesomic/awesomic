/**
 * MCP `templates_rag` server — vector-backed full-page template retrieval (Feature 16).
 *
 * Distinct from the legacy `templates` server (mcp-templates.ts) which
 * still serves the 12 section-block tools (list_templates, get_template,
 * batch_get_templates, search_templates) used by the marketer review
 * path. Two servers coexist so the low-band RAG fallback equals current
 * main behavior — marketer + section blocks remain untouched.
 *
 * Single tool: `search_templates_rag` (vector cosine over
 * template_embeddings). Used by ux_designer, ui_designer,
 * ui_designer_presentations, content_strategy.
 *
 * Per-spawn scope (mirrors mcp-project-files.ts pattern, AGENTS §4 #21):
 *   RAG_TEMPLATES_RUN_ID    — UUID of the run this server serves
 *   RAG_TEMPLATES_PHASE     — phase requesting the search
 *   RAG_TEMPLATES_ROLE      — agent role doing the search
 *
 * Run: bun run src/tools/mcp-templates-rag.ts
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";
import { createStudioMcpServer } from "@/agent/capabilities/tool-argument-guide.ts";
import { createPool, MCP_SUBPROCESS_POOL_MAX } from "@/db/pool.ts";
import { resolveEmbedConfig } from "@/lib/embeddings.ts";
import { searchTemplatesRag, TEMPLATES_RAG_MAX_K } from "@/rag/search-templates-rag.ts";
import { loadConfigSafe } from "@/shared/config.ts";

// ────────────────────────────────────────────────────────────────────
// Per-spawn scope — read once, never re-read
// ────────────────────────────────────────────────────────────────────

function requireUuid(name: string): string {
  const v = process.env[name];
  if (!v || !/^[a-f0-9-]{36}$/.test(v)) {
    throw new Error(`${name} missing or not a UUID — spawn error`);
  }
  return v;
}

function requireString(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} missing — spawn error`);
  return v;
}

const RUN_ID = requireUuid("RAG_TEMPLATES_RUN_ID");
const PHASE = requireString("RAG_TEMPLATES_PHASE");
const ROLE = requireString("RAG_TEMPLATES_ROLE");

// ────────────────────────────────────────────────────────────────────
// DB pool + embed config (scoped to this spawn only)
// ────────────────────────────────────────────────────────────────────

const cfg = loadConfigSafe();
// Explicit small max: this pool belongs to a single stdio subprocess spawned
// per agent turn on first RAG use, so createPool's shared-pool
// DEFAULT_POOL_MAX floor of 20 would let it claim up to 20 connections per
// turn — see issue #2206.
const pool = createPool(cfg.databaseUrl ?? "postgresql://worker:worker_dev@localhost:5432/worker_engine", {
  max: MCP_SUBPROCESS_POOL_MAX,
});
const embedConfig = resolveEmbedConfig();

// ────────────────────────────────────────────────────────────────────
// MCP server
// ────────────────────────────────────────────────────────────────────

const server = createStudioMcpServer({
  name: "awesomic-templates-rag",
  version: "1.0.0",
});

server.tool(
  "search_templates_rag",
  // Description doubles as the agent's usage rule (Req 5.5).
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
    // searchTemplatesRag clamps k into 1..TEMPLATES_RAG_MAX_K, so an out-of-range ask is served, not refused.
    k: z
      .number()
      .int()
      .optional()
      .describe(`How many matches to return. Default 3; at most ${TEMPLATES_RAG_MAX_K} come back.`),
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
    const { payload, isError } = await searchTemplatesRag(
      { pool, embedConfig },
      {
        runId: RUN_ID,
        phase: PHASE,
        role: ROLE,
        query: args.query,
        k: args.k,
        minSimilarity: args.min_similarity,
        kinds: args.kinds,
      },
    );
    return {
      content: [{ type: "text" as const, text: JSON.stringify(payload) }],
      ...(isError ? { isError: true as const } : {}),
    };
  },
);

if (import.meta.main) {
  const transport = new StdioServerTransport();
  server.connect(transport).catch((err) => {
    console.error("[mcp-templates-rag] failed to connect:", err);
    process.exit(1);
  });
  console.error(`[mcp-templates-rag] ready run=${RUN_ID} phase=${PHASE} role=${ROLE}`);
}

export { embedConfig, PHASE, pool, ROLE, RUN_ID, server as mcpTemplatesRagServer };
