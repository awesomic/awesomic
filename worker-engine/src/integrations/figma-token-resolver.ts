import { resolveAgentToolCredential } from "@/agent/agent-tool-credentials.ts";
import { getFigmaOAuthAccessToken } from "@/api/routes/figma-oauth.ts";
import type { PgPool } from "@/db/pool.ts";

export type FigmaTokenAuthKind = "oauth";
export type FigmaTokenSource = "tool_oauth" | "user_oauth";

export interface ResolvedFigmaToken {
  token: string;
  authKind: FigmaTokenAuthKind;
  source: FigmaTokenSource;
  connectedByUserId?: string | null;
  connectedByLabel?: string | null;
}

export interface ResolveFigmaTokenInput {
  teamId: string;
  projectId?: string | null;
  taskId?: string | null;
  actorUserId?: string | null;
  getOAuthAccessToken?: (pool: PgPool, userId: string) => Promise<string | null>;
}

const FIGMA_TOOL_SECRET_KEYS = ["FIGMA_OAUTH_ACCESS_TOKEN", "FIGMA_MCP_ACCESS_TOKEN"] as const;

/**
 * Figma credentials come from two OAuth sources only: the project's Figma
 * Tool (Apps) first, then the actor's personal OAuth grant. There is no
 * team-wide PAT and no env-var token fallback — when neither grant exists
 * this resolves `null` and callers surface the missing connection.
 */
export async function resolveFigmaToken(
  pool: PgPool,
  input: ResolveFigmaTokenInput,
): Promise<ResolvedFigmaToken | null> {
  const toolToken = await resolveFigmaToolToken(pool, input);
  if (toolToken) return toolToken;

  if (input.actorUserId) {
    const resolveOAuthToken = input.getOAuthAccessToken ?? getFigmaOAuthAccessToken;
    try {
      const token = await resolveOAuthToken(pool, input.actorUserId);
      if (token) return { token, authKind: "oauth", source: "user_oauth", connectedByUserId: input.actorUserId };
    } catch (err) {
      console.warn(
        `[figma-token] failed to resolve user OAuth token for user=${input.actorUserId}: ${
          err instanceof Error ? err.message : "unknown error"
        }`,
      );
    }
  }

  return null;
}

async function resolveFigmaToolToken(pool: PgPool, input: ResolveFigmaTokenInput): Promise<ResolvedFigmaToken | null> {
  const credential = await resolveAgentToolCredential(pool, {
    teamId: input.teamId,
    projectId: input.projectId,
    taskId: input.taskId,
    actorUserId: input.actorUserId,
    slug: "figma",
    secretKeys: FIGMA_TOOL_SECRET_KEYS,
  });
  if (!credential) return null;
  const settings = safeObject(credential.settings);
  return {
    token: credential.secret,
    authKind: "oauth",
    source: "tool_oauth",
    connectedByUserId: credential.createdBy,
    connectedByLabel: connectedByLabel(settings),
  };
}

function safeObject(raw: unknown): Record<string, unknown> {
  const value = typeof raw === "string" ? safeParse(raw) : raw;
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function safeParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function connectedByLabel(settings: Record<string, unknown>): string | null {
  const handle = typeof settings.figma_user_handle === "string" ? settings.figma_user_handle.trim() : "";
  if (handle) return handle.startsWith("@") ? handle : `@${handle}`;
  const email = typeof settings.connected_by_email === "string" ? settings.connected_by_email.trim() : "";
  if (email) return email;
  const name = typeof settings.connected_by_name === "string" ? settings.connected_by_name.trim() : "";
  if (name) return name;
  return null;
}
