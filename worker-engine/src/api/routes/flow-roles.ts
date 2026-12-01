/**
 * Read-only role/capability surface for the v2 agentic runtime.
 *
 * v1 exposed editable role configs and role-specific test runs. v2 gets its
 * capability source of truth from `src/agent/capabilities/agents/*.yaml` and
 * starts work through `/agent/message`; this route remains as a diagnostic
 * compatibility surface for the existing admin UI.
 */

import { OPENCODE_GLM_5_3_MODEL_ID, OPENCODE_KIMI_K3_MODEL_ID } from "@/agent/model-ids.ts";
import { type CanonicalAgent, loadCanonicalAgents } from "@/agent/subagents/capability-loader.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { NotFoundError } from "@/shared/index.ts";

interface RoleConfigRow {
  slug: string;
  display_name: string;
  model: string;
  effort: string;
  allowed_tools: string[] | string;
  mcp_servers: Record<string, unknown> | string;
  updated_at: string;
}

function titleize(slug: string): string {
  return slug.replace(/_/g, " ").replace(/\b\w/g, (char) => char.toUpperCase());
}

function parseJsonbArray(val: string[] | string): string[] {
  if (Array.isArray(val)) return val;
  if (typeof val === "string") {
    try {
      return JSON.parse(val) as string[];
    } catch {
      return [];
    }
  }
  return [];
}

function buildRoleResponse(row: RoleConfigRow) {
  return {
    slug: row.slug,
    display_name: row.display_name,
    model: row.model,
    effort: row.effort,
    allowed_tools: parseJsonbArray(row.allowed_tools),
    prompt_length: 0,
    prompt_preview: null,
    updated_at: row.updated_at,
  };
}

function buildCapabilityRoleResponse(agent: CanonicalAgent) {
  return {
    slug: agent.name,
    display_name: titleize(agent.name),
    model: agent.models.claude ?? agent.models.codex ?? "provider-default",
    effort: "provider-default",
    allowed_tools: agent.tools,
    prompt_length: agent.prompt.length,
    prompt_preview: agent.description || null,
    updated_at: null,
  };
}

async function loadCapabilityMap(): Promise<Map<string, CanonicalAgent>> {
  const agents = await loadCanonicalAgents();
  return new Map(agents.map((agent) => [agent.name, agent]));
}

export function createFlowRolesHandlers(pool: PgPool) {
  async function handleListRoles(_req: Request): Promise<Response> {
    const result = await pool.query<RoleConfigRow>(
      `SELECT slug, display_name, model, effort, allowed_tools, mcp_servers, updated_at
       FROM role_configs
       ORDER BY slug`,
    );

    if (result.rows.length > 0) {
      return jsonResponse({ roles: result.rows.map((row) => buildRoleResponse(row)) });
    }

    const agents = await loadCanonicalAgents();
    return jsonResponse({ roles: agents.map((agent) => buildCapabilityRoleResponse(agent)) });
  }

  async function handleGetRole(_req: Request, slug: string): Promise<Response> {
    const result = await pool.query<RoleConfigRow>(
      `SELECT slug, display_name, model, effort, allowed_tools, mcp_servers, updated_at
       FROM role_configs
       WHERE slug = $1`,
      [slug],
    );

    if (result.rows.length > 0) {
      return jsonResponse(buildRoleResponse(result.rows[0]!));
    }

    const agent = (await loadCapabilityMap()).get(slug);
    if (!agent) {
      throw new NotFoundError("Role", slug);
    }
    return jsonResponse(buildCapabilityRoleResponse(agent));
  }

  async function handleUpdateRole(_req: Request, slug: string): Promise<Response> {
    return jsonResponse(
      {
        error: "FLOWS_READ_ONLY",
        message: "v2 agent capabilities are file-managed in src/agent/capabilities/agents.",
        slug,
      },
      405,
    );
  }

  async function handleGetPrompt(_req: Request, slug: string): Promise<Response> {
    const agent = (await loadCapabilityMap()).get(slug);
    if (!agent) {
      throw new NotFoundError("Role", slug);
    }
    return jsonResponse({ slug, text: agent.prompt, is_customized: false });
  }

  async function handleUpdatePrompt(_req: Request, slug: string): Promise<Response> {
    return jsonResponse(
      {
        error: "PROMPTS_FILE_MANAGED",
        message: "v2 prompts are file-managed in src/agent/capabilities/agents.",
        slug,
      },
      405,
    );
  }

  async function handleDeletePrompt(_req: Request, slug: string): Promise<Response> {
    return jsonResponse(
      {
        error: "PROMPTS_FILE_MANAGED",
        message: "v2 prompts are file-managed in src/agent/capabilities/agents.",
        slug,
      },
      405,
    );
  }

  async function handleTestRole(_req: Request, slug: string): Promise<Response> {
    return jsonResponse(
      {
        error: "ROLE_TEST_REMOVED",
        message: "v2 starts work through POST /agent/message with the task-selected provider.",
        slug,
      },
      410,
    );
  }

  function handleGetMeta(_req: Request): Response {
    return jsonResponse({
      providers: [
        { id: "claude", name: "Claude" },
        { id: "codex", name: "Codex" },
        { id: "opencode", name: "OpenCode" },
      ],
      models: [
        { id: "claude-fable-5-2", name: "Claude Fable 5.2", provider: "claude", supports_effort: true },
        { id: "claude-opus-4-8[1m]", name: "Claude Opus 4.8 1M", provider: "claude", supports_effort: true },
        { id: "gpt-6.1-terra", name: "GPT-6.1 Terra", provider: "codex", supports_effort: true },
        { id: OPENCODE_GLM_5_3_MODEL_ID, name: "GLM 5.3", provider: "opencode", supports_effort: true },
        { id: OPENCODE_KIMI_K3_MODEL_ID, name: "Kimi K3", provider: "opencode", supports_effort: false },
      ],
      tools: [
        { name: "Read", server: "builtin", description: "Read files in the task workspace" },
        { name: "Write", server: "builtin", description: "Write files in the task workspace" },
        { name: "Edit", server: "builtin", description: "Edit files in the task workspace" },
        { name: "Glob", server: "builtin", description: "Search file paths in the task workspace" },
        { name: "Grep", server: "builtin", description: "Search file content in the task workspace" },
        { name: "Bash", server: "builtin", description: "Run workspace-scoped shell commands" },
        { name: "mcp__browser__browse_url", server: "browser", description: "Browse a reference URL" },
        { name: "mcp__imagegen__generate_image", server: "imagegen", description: "Generate AI imagery" },
        { name: "mcp__deploy__deploy_preview", server: "deploy", description: "Save preview HTML" },
        { name: "mcp__quality__score_html", server: "quality", description: "Score generated HTML quality" },
      ],
    });
  }

  return {
    handleListRoles,
    handleGetRole,
    handleUpdateRole,
    handleTestRole,
    handleGetPrompt,
    handleUpdatePrompt,
    handleDeletePrompt,
    handleGetMeta,
  };
}
