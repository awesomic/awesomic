import { randomBytes, randomUUID } from "node:crypto";
import type Redis from "ioredis";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { ALLOWED_ORIGINS } from "@/api/middleware/cors.ts";
import type { RateLimiter } from "@/api/middleware/rate-limit.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import {
  type ConnectStateStore,
  createConnectStateStore,
  issueConfirmCode,
  newConnectToken,
} from "@/apps/app-connect-state.ts";
import { normalizeReturnTo } from "@/auth/oauth/oauth-core.ts";
import type { PgPool } from "@/db/pool.ts";
import { authorizeProjectForActor } from "@/projects/collaboration.ts";
import { loadViewerScope } from "@/projects/viewer-scope.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";
import { PROBE_RATE_LIMIT_KEY_PREFIX } from "./mcp-custom-servers.ts";
import { customAppOriginSql } from "./mcp-installation-ops.ts";

/** Where the chain returns after sign-in: same rules as the Composio start (`parseReturnTo`). */
function parseReturnTo(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return "/apps";
  if (typeof value !== "string" || value.length > 512) return null;
  return normalizeReturnTo(value) === value ? value : null;
}

export interface CustomMcpOAuthInstallation {
  installation_id: string;
  created_by: string | null;
  team_id: string;
  display_name: string;
  scope_type: "user" | "team" | "project";
  scope_id: string | null;
  registration_id: string | null;
  issuer: string | null;
  resource: string | null;
  client_id: string | null;
  redirect_uri: string | null;
  token_endpoint: string | null;
}

export type CustomMcpOAuthAuthority = "allowed" | "unavailable" | "not_found";

/** What an own-scope member is told; the same words on the API, the row and the sheet. */
export const CUSTOM_MCP_UNAVAILABLE_MESSAGE = "Not available for your account";

/** One authority rule for both start and callback; no route may widen it. */
export async function customMcpOAuthAuthority(
  pool: Pick<PgPool, "query">,
  row: CustomMcpOAuthInstallation,
  ctx: Pick<AuthContext, "userId" | "userRole" | "teamId" | "teamRole">,
): Promise<CustomMcpOAuthAuthority> {
  // Every sign-in belongs to the app's team, so leaving the team ends it for every
  // scope — the creator of a "Just me" app included.
  const membership = await pool.query<{ present: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM memberships WHERE team_id=$1 AND user_id=$2) AS present`,
    [row.team_id, ctx.userId],
  );
  if (!membership.rows[0]?.present) return "not_found";
  if (row.scope_type === "user") return row.created_by === ctx.userId ? "allowed" : "not_found";
  if (row.scope_type === "project") {
    if (!row.scope_id) return "not_found";
    return (await authorizeProjectForActor(pool, row.scope_id, ctx)) === "none" ? "not_found" : "allowed";
  }
  if (row.created_by !== ctx.userId && (await loadViewerScope(pool, row.team_id, ctx.userId)) === "own") {
    return "unavailable";
  }
  return "allowed";
}

/**
 * The person finishing a sign-in, read from the database: the callback lands in a
 * browser with no Studio session, so the request carries no team role. Their Studio
 * role and their membership in the app's own team stand in for the session the
 * start route checked; a disabled account has no actor.
 */
export async function loadCustomMcpOAuthActor(
  pool: Pick<PgPool, "query">,
  row: Pick<CustomMcpOAuthInstallation, "team_id">,
  userId: string,
): Promise<Pick<AuthContext, "userId" | "userRole" | "teamId" | "teamRole"> | null> {
  const result = await pool.query<{ user_role: string | null; team_role: string | null }>(
    `SELECT u.role AS user_role, m.role AS team_role
       FROM users u
       LEFT JOIN memberships m ON m.user_id = u.id AND m.team_id = $2
      WHERE u.id = $1 AND u.disabled = FALSE`,
    [userId, row.team_id],
  );
  const actor = result.rows[0];
  if (!actor) return null;
  return {
    userId,
    userRole: actor.user_role === "admin" ? "admin" : "user",
    teamId: actor.team_role ? row.team_id : null,
    teamRole: actor.team_role,
  };
}

/**
 * Holds the person's account and their membership in the app's team until the caller's
 * transaction ends, in the order every offboarding path can wait behind without a cycle:
 * the account first with `FOR KEY SHARE` (account deletion's `FOR UPDATE` waits for it,
 * team removal's `UPDATE users SET team_id` does not), then the membership, which team
 * removal deletes before anything else. False when either is already gone.
 */
export async function holdCustomMcpSignInActor(
  client: Pick<PgPool, "query">,
  userId: string,
  teamId: string,
): Promise<boolean> {
  const account = await client.query(`SELECT 1 FROM users WHERE id = $1 AND disabled = FALSE FOR KEY SHARE`, [userId]);
  if (account.rows.length === 0) return false;
  const membership = await client.query(`SELECT 1 FROM memberships WHERE user_id = $1 AND team_id = $2 FOR SHARE`, [
    userId,
    teamId,
  ]);
  return membership.rows.length > 0;
}

export async function loadCustomMcpOAuthInstallation(
  pool: Pick<PgPool, "query">,
  id: string,
): Promise<CustomMcpOAuthInstallation | null> {
  const result = await pool.query<CustomMcpOAuthInstallation>(
    `SELECT mi.id::text installation_id, ms.created_by::text, mi.team_id::text, ms.display_name,
            origin.scope_type, origin.scope_id::text, c.registration_id::text, c.issuer, c.resource,
            c.client_id, c.redirect_uri, c.token_endpoint
       FROM mcp_installations mi
       JOIN mcp_servers ms ON ms.id=mi.server_id
       LEFT JOIN LATERAL (${customAppOriginSql("mi.id", "ms.created_at")}) origin ON TRUE
       LEFT JOIN mcp_custom_oauth_clients c ON c.installation_id=mi.id
      WHERE mi.id=$1`,
    [id],
  );
  return result.rows[0] ?? null;
}

export interface CustomMcpOAuthRouteDeps {
  pool: PgPool;
  redis: Redis;
  state?: ConnectStateStore;
  publicAppUrl: string;
  /** The custom-app probe limiter: starting a chain sends the browser to a caller-chosen server too. */
  rateLimiter: RateLimiter;
}

const verifier = () => randomBytes(32).toString("base64url");

/**
 * `POST /mcp/installations/:id/oauth/start`: mints the app-connect queue whose one
 * step is this person's sign-in to a custom app. The queue runs on the origin the
 * registration's redirect URI names and is bound to that registration version;
 * the public `go` and `callback` routes carry the step (`custom-mcp-oauth-chain.ts`).
 */
export function createCustomMcpOAuthRoutes(deps: CustomMcpOAuthRouteDeps) {
  const state = deps.state ?? createConnectStateStore(deps.redis);
  return {
    async start(req: Request, ctx: AuthContext) {
      const id = new URL(req.url).pathname.split("/").at(-3)!;
      const row = await loadCustomMcpOAuthInstallation(deps.pool, id);
      if (!row) throw new NotFoundError("installation", id);
      const authority = await customMcpOAuthAuthority(deps.pool, row, ctx);
      if (authority === "not_found") throw new NotFoundError("installation", id);
      if (authority === "unavailable") {
        return jsonResponse({ error: "unavailable", message: CUSTOM_MCP_UNAVAILABLE_MESSAGE }, 403);
      }
      const body = req.headers.get("content-type")?.includes("json") ? await readJsonBody(req) : {};
      const returnTo = parseReturnTo(body.return_to);
      if (!returnTo) throw new ValidationError("return_to must be a path on this app");
      const limited = await deps.rateLimiter.check(`${PROBE_RATE_LIMIT_KEY_PREFIX}${ctx.userId}`);
      if (limited) return limited;
      if (!row.registration_id || !row.redirect_uri || !row.client_id || !row.token_endpoint || !row.resource) {
        return jsonResponse({ error: "unavailable", message: "This app has no sign-in to start" }, 409);
      }
      const requestOrigin = req.headers.get("origin");
      const appOrigin = requestOrigin && ALLOWED_ORIGINS.has(requestOrigin) ? requestOrigin : deps.publicAppUrl;
      const connectOrigin = new URL(row.redirect_uri).origin;
      const openExternally = connectOrigin !== appOrigin;
      const confirm = openExternally ? issueConfirmCode() : null;
      const queueId = randomUUID();
      const handoff = await state.createHandoff(queueId);
      const stepState = newConnectToken();
      const pkceVerifier = verifier();
      await state.createQueue(queueId, {
        userId: ctx.userId,
        email: ctx.email,
        toolkits: [id],
        connectionIds: {},
        done: [],
        failed: [],
        returnTo,
        connectOrigin,
        cookieHash: null,
        sessionBound: !openExternally,
        confirmCodeHash: confirm?.hash ?? null,
        confirmed: false,
        pendingStep: {
          kind: "custom_mcp",
          state: stepState,
          installationId: id,
          pkceVerifier,
          // The chain is bound to this registration version from its first page on.
          registrationId: row.registration_id,
          displayName: row.display_name,
          resource: row.resource,
          issuer: row.issuer ?? undefined,
        },
      });
      await state.putStep(stepState, {
        kind: "custom_mcp",
        queueId,
        userId: ctx.userId,
        installationId: id,
        pkceVerifier,
        registrationId: row.registration_id,
      });
      return jsonResponse(
        {
          first_url: `${connectOrigin}/api/apps/connections/go?handoff=${handoff}`,
          open_externally: openExternally,
          confirm_code: confirm?.code ?? null,
        },
        201,
      );
    },
  };
}
