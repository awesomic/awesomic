import { createHash, randomBytes } from "node:crypto";
import { forwardedHttpProtocol } from "@/api/auth-cookies.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse } from "@/api/utils.ts";
import { accountWriteEligibleUserSql } from "@/db/account-write-eligibility.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  formatFigmaOAuthAuthorizeScopes,
  resolveFigmaOAuthAuthorizeScopes,
} from "@/integrations/figma-oauth-scopes.ts";
import { encryptTeamSecret, isTeamSecretCryptoConfigured, lastFourOfTeamSecret } from "@/secrets/team-secrets.ts";
import { ForbiddenError, isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";
import { instanceDefaults } from "@/shared/instance-defaults.ts";
import { requireProjectEditorOrAdmin } from "./mcp-installation-ops.ts";
import { recomputeMcpInstallationStatus } from "./mcp-status.ts";

const SLACK_MCP_SLUG = "slack";
const SLACK_MCP_ACCESS_TOKEN_KEY = "SLACK_MCP_ACCESS_TOKEN";
const SLACK_AUTHORIZE_URL = "https://slack.com/oauth/v2_user/authorize";
const SLACK_TOKEN_URL = "https://slack.com/api/oauth.v2.user.access";
const SLACK_STATE_TTL_MS = 10 * 60 * 1000;
const ORDINAL_MCP_SLUG = "ordinal";
const ORDINAL_MCP_ACCESS_TOKEN_KEY = "ORDINAL_MCP_ACCESS_TOKEN";
const ORDINAL_AUTHORIZE_URL = "https://mletdxmpsjlbfpnymbcu.supabase.co/auth/v1/oauth/authorize";
const ORDINAL_TOKEN_URL = "https://mletdxmpsjlbfpnymbcu.supabase.co/auth/v1/oauth/token";
const ORDINAL_CLIENT_REGISTRATION_URL = "https://mletdxmpsjlbfpnymbcu.supabase.co/auth/v1/oauth/clients/register";
const ORDINAL_SCOPES = ["openid", "email", "profile"] as const;
const ORDINAL_DYNAMIC_CLIENT_ID_SETTING = "ordinal_oauth_client_id";
const ORDINAL_DYNAMIC_REDIRECT_URI_SETTING = "ordinal_oauth_redirect_uri";
const PUBLIC_APP_HOSTS: ReadonlySet<string> = new Set(instanceDefaults.mcpOAuthAppHosts);
const FIGMA_TOOL_SLUG = "figma";
const FIGMA_TOOL_OAUTH_ACCESS_TOKEN_KEY = "FIGMA_MCP_ACCESS_TOKEN";
const FIGMA_AUTHORIZE_URL = "https://www.figma.com/oauth";
const FIGMA_TOKEN_URL = "https://api.figma.com/v1/oauth/token";
const FIGMA_ME_URL = "https://api.figma.com/v1/me";
const SLACK_READ_SCOPES = [
  "search:read.public",
  "search:read.private",
  "search:read.mpim",
  "search:read.im",
  "search:read.files",
  "files:read",
  "emoji:read",
  "search:read.users",
  "channels:history",
  "groups:history",
  "mpim:history",
  "im:history",
  "canvases:read",
  "users:read",
  "users:read.email",
  "channels:read",
  "groups:read",
  "mpim:read",
] as const;

interface McpOAuthConfig {
  providerSlug: "slack" | "ordinal" | "figma";
  displayName: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  authorizeUrl: string;
  tokenUrl: string;
  scopes: readonly string[];
  secretKey: string;
  defaultReturnTo: string;
}

interface McpOAuthInstallationRow {
  installation_id: string;
  team_id: string;
  server_id: string;
  version_id: string;
  status: string;
  server_status: string;
  validation_status: string;
  slug: string;
  settings: Record<string, unknown> | null;
}

interface McpOAuthStateRow {
  installation_id: string;
  team_id: string;
  user_id: string | null;
  pkce_verifier: string;
  redirect_target: string | null;
}

interface McpOAuthTokenResponse {
  ok?: boolean;
  access_token?: string;
  refresh_token?: string;
  user_id?: string;
  scope?: string;
  error?: string;
  error_description?: string;
  team?: {
    id?: string;
    name?: string;
  };
  authed_user?: {
    id?: string;
    scope?: string;
    access_token?: string;
  };
}

interface McpOAuthTokenResult {
  accessToken: string | null;
  reason: string;
  teamId?: string;
  teamName?: string;
  userId?: string;
  userHandle?: string;
  scopes: string[];
}

interface McpOAuthRoutesDeps {
  pool: PgPool;
  fetchImpl?: typeof fetch;
}

export function createMcpOAuthRoutes({ pool, fetchImpl = fetch }: McpOAuthRoutesDeps) {
  async function startOAuth(req: Request, ctx: AuthContext): Promise<Response> {
    requireTeamAdmin(ctx);
    const installationId = normalizeInstallationId(new URL(req.url).pathname, "/oauth/start");
    const installation = await getOAuthInstallation(pool, installationId, ctx.teamId);
    const cfg = await resolveOAuthConfigForStart(req, installation);
    if (!cfg) {
      return jsonResponse(
        {
          error: "oauth_not_configured",
          message: oauthConfigMissingMessage(installation.slug),
        },
        503,
      );
    }
    if (!isTeamSecretCryptoConfigured()) {
      return jsonResponse(
        {
          error: "encryption_not_configured",
          message: "SOMIC_SECRET_ENC_KEY is not configured, so OAuth tokens cannot be stored.",
        },
        503,
      );
    }

    if (installation.status === "revoked") {
      throw new ValidationError(`This ${cfg.displayName} Agent Tool installation is revoked`);
    }
    if (installation.server_status !== "active") throw new ValidationError("Only active Agent Tools can be connected");
    if (installation.validation_status !== "passed") {
      throw new ValidationError("Only validated Agent Tools can be connected");
    }

    const returnTo = safeReturnPath(new URL(req.url).searchParams.get("return_to"), cfg.defaultReturnTo);
    const state = base64UrlEncode(randomBytes(24));
    const { verifier, challenge } = generatePkcePair();
    await pool.query(
      `INSERT INTO mcp_oauth_states (
         installation_id,
         team_id,
         user_id,
         state,
         pkce_verifier,
         redirect_target,
         expires_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)`,
      [
        installation.installation_id,
        installation.team_id,
        ctx.userId,
        state,
        verifier,
        returnTo,
        new Date(Date.now() + SLACK_STATE_TTL_MS).toISOString(),
      ],
    );

    const authorizeUrl = new URL(cfg.authorizeUrl);
    authorizeUrl.searchParams.set("client_id", cfg.clientId);
    authorizeUrl.searchParams.set("redirect_uri", cfg.redirectUri);
    authorizeUrl.searchParams.set("scope", formatOAuthScopes(cfg));
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("code_challenge", challenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    return Response.redirect(authorizeUrl.toString(), 302);
  }

  /**
   * Provider → the person's browser → here, with their Studio session. The
   * state must belong to the signed-in user, so a connect link someone else
   * started cannot attach the victim's provider account to the starter's
   * installation.
   */
  async function oauthCallback(req: Request, ctx: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    const state = url.searchParams.get("state");
    const oauthError = url.searchParams.get("error");
    if (!state) throw new ValidationError("Missing OAuth state");

    const stateRecord = await consumeState(pool, state);
    if (!stateRecord) {
      return Response.redirect(uiReturnUrl(req, "/apps", { mcp_oauth: "failed", reason: "state_expired" }), 302);
    }
    if (stateRecord.user_id !== ctx.userId) {
      console.warn(`[mcp-oauth] OAuth state belongs to another user installation_id=${stateRecord.installation_id}`);
      return Response.redirect(uiReturnUrl(req, "/apps", { mcp_oauth: "failed", reason: "state_mismatch" }), 302);
    }

    let installation: McpOAuthInstallationRow;
    try {
      installation = await getOAuthInstallation(pool, stateRecord.installation_id, stateRecord.team_id);
    } catch (err) {
      if (err instanceof NotFoundError) {
        return Response.redirect(
          uiReturnUrl(req, stateRecord.redirect_target ?? "/apps", {
            mcp_oauth: "failed",
            reason: "installation_not_found",
          }),
          302,
        );
      }
      throw err;
    }
    const cfg = loadOAuthConfig(installation.slug, installation);
    if (!cfg)
      return jsonResponse(
        { error: "oauth_not_configured", message: oauthConfigMissingMessage(installation.slug) },
        503,
      );

    if (oauthError) {
      return Response.redirect(
        uiReturnUrl(req, stateRecord.redirect_target ?? cfg.defaultReturnTo, {
          mcp_oauth: "failed",
          reason: oauthError.slice(0, 50),
        }),
        302,
      );
    }

    const code = url.searchParams.get("code");
    if (!code) throw new ValidationError("Missing OAuth code");

    const token = await exchangeOAuthToken(fetchImpl, cfg, code, stateRecord.pkce_verifier);
    if (!token.accessToken) {
      return Response.redirect(
        uiReturnUrl(req, stateRecord.redirect_target ?? cfg.defaultReturnTo, {
          mcp_oauth: "failed",
          reason: token.reason,
        }),
        302,
      );
    }

    const ciphertext = encryptTeamSecret(token.accessToken);
    const last4 = lastFourOfTeamSecret(token.accessToken);
    const persistedConnection = await pool.query(
      `WITH eligible AS MATERIALIZED (
         ${accountWriteEligibleUserSql("$5", "update")}
       ), updated_installation AS (
       UPDATE mcp_installations
          SET settings = COALESCE(settings, '{}'::jsonb) || $3::jsonb,
              health_status = 'unknown',
              last_error_code = NULL,
              last_error_message = NULL,
              updated_at = now()
         FROM eligible
        WHERE mcp_installations.id = $1 AND mcp_installations.team_id = $2
        RETURNING mcp_installations.id
       )
       INSERT INTO mcp_installation_secrets (
         installation_id,
         secret_key,
         ciphertext,
         last4,
         rotated_at,
         created_by
       )
       SELECT updated_installation.id, $4, $6, $7, now(), eligible.id
         FROM updated_installation
         JOIN eligible ON TRUE
       ON CONFLICT (installation_id, secret_key) DO UPDATE SET
         ciphertext = EXCLUDED.ciphertext,
         last4 = EXCLUDED.last4,
         rotated_at = now(),
         created_by = EXCLUDED.created_by
       RETURNING installation_id`,
      [
        stateRecord.installation_id,
        stateRecord.team_id,
        JSON.stringify({
          workspace: token.teamName ?? token.teamId ?? null,
          team_id: token.teamId ?? null,
          user_id: token.userId ?? null,
          figma_user_id: cfg.providerSlug === "figma" ? (token.userId ?? null) : undefined,
          figma_user_handle: cfg.providerSlug === "figma" ? (token.userHandle ?? null) : undefined,
          connected_by_user_id: stateRecord.user_id,
          connected_by_label:
            cfg.providerSlug === "figma" ? (token.userHandle ? `@${token.userHandle}` : (token.userId ?? null)) : null,
          provider: cfg.providerSlug,
          scopes: token.scopes,
        }),
        cfg.secretKey,
        stateRecord.user_id,
        ciphertext,
        last4,
      ],
    );
    if (persistedConnection.rowCount === 0) {
      return Response.redirect(
        uiReturnUrl(req, stateRecord.redirect_target ?? cfg.defaultReturnTo, {
          mcp_oauth: "failed",
          reason: "account_unavailable",
        }),
        302,
      );
    }
    let nextStatus: string | null = null;
    try {
      nextStatus = await recomputeMcpInstallationStatus(pool, stateRecord.installation_id);
    } catch (err) {
      console.warn(
        `[mcp-oauth] ${cfg.displayName} installation status recompute failed installation_id=${stateRecord.installation_id}: ${
          err instanceof Error ? err.message : "unknown error"
        }`,
      );
    }
    if (nextStatus === "configured") {
      try {
        await enableScopedRuntimeAvailability(pool, installation, stateRecord.redirect_target, ctx);
      } catch (err) {
        console.warn(
          `[mcp-oauth] scoped runtime availability failed installation_id=${stateRecord.installation_id}: ${
            err instanceof Error ? err.message : "unknown error"
          }`,
        );
      }
    }

    return Response.redirect(
      uiReturnUrl(req, stateRecord.redirect_target ?? cfg.defaultReturnTo, { mcp_oauth: "connected" }),
      302,
    );
  }

  return { startOAuth, oauthCallback };

  async function resolveOAuthConfigForStart(
    req: Request,
    installation: McpOAuthInstallationRow,
  ): Promise<McpOAuthConfig | null> {
    if (installation.slug !== ORDINAL_MCP_SLUG) return loadOAuthConfig(installation.slug, installation);

    const cfg = loadOAuthConfig(installation.slug, installation, buildDefaultOrdinalRedirectUri(req));
    if (!cfg || cfg.clientId) return cfg;

    const registered = await registerOrdinalOAuthClient(fetchImpl, cfg.redirectUri);
    if (!registered) return null;
    await pool.query(
      `UPDATE mcp_installations
          SET settings = COALESCE(settings, '{}'::jsonb) || $3::jsonb,
              updated_at = now()
        WHERE id = $1 AND team_id = $2`,
      [
        installation.installation_id,
        installation.team_id,
        JSON.stringify({
          [ORDINAL_DYNAMIC_CLIENT_ID_SETTING]: registered.clientId,
          [ORDINAL_DYNAMIC_REDIRECT_URI_SETTING]: cfg.redirectUri,
        }),
      ],
    );
    return { ...cfg, clientId: registered.clientId };
  }
}

function loadOAuthConfig(
  slug: string,
  installation?: Pick<McpOAuthInstallationRow, "settings">,
  fallbackOrdinalRedirectUri?: string,
): McpOAuthConfig | null {
  if (slug === SLACK_MCP_SLUG) {
    const clientId = process.env.SLACK_MCP_CLIENT_ID?.trim();
    const clientSecret = process.env.SLACK_MCP_CLIENT_SECRET?.trim();
    const redirectUri = process.env.SLACK_MCP_REDIRECT_URI?.trim();
    if (!clientId || !clientSecret || !redirectUri) return null;
    return {
      providerSlug: "slack",
      displayName: "Slack",
      clientId,
      clientSecret,
      redirectUri,
      authorizeUrl: SLACK_AUTHORIZE_URL,
      tokenUrl: SLACK_TOKEN_URL,
      scopes: SLACK_READ_SCOPES,
      secretKey: SLACK_MCP_ACCESS_TOKEN_KEY,
      defaultReturnTo: "/explore?type=apps",
    };
  }

  if (slug === ORDINAL_MCP_SLUG) {
    const clientId =
      process.env.ORDINAL_MCP_CLIENT_ID?.trim() ||
      settingString(installation?.settings, ORDINAL_DYNAMIC_CLIENT_ID_SETTING);
    const clientSecret = process.env.ORDINAL_MCP_CLIENT_SECRET?.trim();
    const redirectUri =
      process.env.ORDINAL_MCP_REDIRECT_URI?.trim() ||
      settingString(installation?.settings, ORDINAL_DYNAMIC_REDIRECT_URI_SETTING) ||
      fallbackOrdinalRedirectUri;
    if (!redirectUri) return null;
    return {
      providerSlug: "ordinal",
      displayName: "Ordinal",
      clientId: clientId ?? "",
      ...(clientSecret ? { clientSecret } : {}),
      redirectUri,
      authorizeUrl: ORDINAL_AUTHORIZE_URL,
      tokenUrl: ORDINAL_TOKEN_URL,
      scopes: ORDINAL_SCOPES,
      secretKey: ORDINAL_MCP_ACCESS_TOKEN_KEY,
      defaultReturnTo: "/explore?type=apps",
    };
  }

  if (slug === FIGMA_TOOL_SLUG) {
    const clientId = process.env.FIGMA_TOOL_OAUTH_CLIENT_ID?.trim() || process.env.FIGMA_OAUTH_CLIENT_ID?.trim();
    const clientSecret =
      process.env.FIGMA_TOOL_OAUTH_CLIENT_SECRET?.trim() || process.env.FIGMA_OAUTH_CLIENT_SECRET?.trim();
    const redirectUri = process.env.FIGMA_TOOL_OAUTH_REDIRECT_URI?.trim() || process.env.FIGMA_MCP_REDIRECT_URI?.trim();
    if (!clientId || !clientSecret || !redirectUri) return null;
    return {
      providerSlug: "figma",
      displayName: "Figma",
      clientId,
      clientSecret,
      redirectUri,
      authorizeUrl: FIGMA_AUTHORIZE_URL,
      tokenUrl: FIGMA_TOKEN_URL,
      scopes: resolveFigmaOAuthAuthorizeScopes(),
      secretKey: FIGMA_TOOL_OAUTH_ACCESS_TOKEN_KEY,
      defaultReturnTo: "/explore?type=apps",
    };
  }

  return null;
}

function oauthConfigMissingMessage(slug: string): string {
  if (slug === ORDINAL_MCP_SLUG) {
    return "Could not prepare Ordinal OAuth. Dynamic client registration failed; set ORDINAL_MCP_CLIENT_ID and ORDINAL_MCP_REDIRECT_URI if registration is unavailable.";
  }
  if (slug === FIGMA_TOOL_SLUG) {
    return "FIGMA_OAUTH_CLIENT_ID / FIGMA_OAUTH_CLIENT_SECRET and FIGMA_TOOL_OAUTH_REDIRECT_URI (or FIGMA_MCP_REDIRECT_URI) must be set on the worker.";
  }
  return "SLACK_MCP_CLIENT_ID / SLACK_MCP_CLIENT_SECRET / SLACK_MCP_REDIRECT_URI must be set on the worker.";
}

async function getOAuthInstallation(
  pool: PgPool,
  installationId: string,
  teamId: string,
): Promise<McpOAuthInstallationRow> {
  const result = await pool.query<McpOAuthInstallationRow>(
    `SELECT mi.id::text AS installation_id,
            mi.team_id::text AS team_id,
            mi.server_id::text AS server_id,
            mi.version_id::text AS version_id,
            mi.status,
            ms.status AS server_status,
            msv.validation_status,
            ms.slug,
            mi.settings
       FROM mcp_installations mi
       JOIN mcp_servers ms ON ms.id = mi.server_id
       JOIN mcp_server_versions msv ON msv.id = mi.version_id
      WHERE mi.id = $1 AND mi.team_id = $2`,
    [installationId, teamId],
  );
  const row = result.rows[0];
  if (!row) throw new NotFoundError("mcp installation", installationId);
  if (row.slug !== SLACK_MCP_SLUG && row.slug !== ORDINAL_MCP_SLUG && row.slug !== FIGMA_TOOL_SLUG) {
    throw new ValidationError("OAuth connection is not supported for this Agent Tool");
  }
  return row;
}

async function enableScopedRuntimeAvailability(
  pool: PgPool,
  installation: Pick<McpOAuthInstallationRow, "installation_id" | "team_id" | "server_id" | "version_id">,
  redirectTarget: string | null,
  ctx: AuthContext,
): Promise<void> {
  const scope = scopedReturnTarget(redirectTarget);
  if (!scope) return;
  const exists = await scopedTargetBelongsToTeam(pool, installation.team_id, scope);
  if (!exists) return;
  if (scope.scopeType === "project") await requireProjectEditorOrAdmin(pool, scope.scopeId, ctx);

  await pool.query(
    `INSERT INTO mcp_bindings (
       team_id,
       installation_id,
       server_id,
       version_id,
       scope_type,
       scope_id,
       enabled,
       priority,
       activation_mode,
       settings,
       created_by
     )
     VALUES ($1, $2, $3, $4, $5, $6, TRUE, 100, $7, '{}'::jsonb, $8)
     ON CONFLICT (
       team_id,
       scope_type,
       COALESCE(scope_id, '00000000-0000-0000-0000-000000000000'::uuid),
       installation_id
     )
     DO UPDATE SET
       enabled = TRUE,
       version_id = EXCLUDED.version_id,
       activation_mode = EXCLUDED.activation_mode,
       created_by = EXCLUDED.created_by`,
    [
      installation.team_id,
      installation.installation_id,
      installation.server_id,
      installation.version_id,
      scope.scopeType,
      scope.scopeId,
      scope.scopeType === "task" ? "auto" : "available",
      ctx.userId,
    ],
  );
}

/** One app's Explore popup (`/explore/apps/<slug>`), where the connect sheet now starts sign-in. */
const EXPLORE_APP_DETAIL_PATH = /^\/explore\/apps\/[^/]+\/?$/;

/** Apps pages whose `?project=` / `?task=` may bind the new connection: Explore's popup plus legacy `/apps` and `/tools`. */
function isScopedAppsReturnPath(path: string): boolean {
  return (
    path === "/apps" ||
    path.startsWith("/apps/") ||
    path === "/tools" ||
    path.startsWith("/tools/") ||
    EXPLORE_APP_DETAIL_PATH.test(path)
  );
}

function scopedReturnTarget(redirectTarget: string | null): { scopeType: "project" | "task"; scopeId: string } | null {
  if (!redirectTarget) return null;
  let url: URL;
  try {
    url = new URL(redirectTarget, "https://studio.local");
  } catch {
    return null;
  }
  if (!isScopedAppsReturnPath(url.pathname)) return null;

  const projectId = url.searchParams.get("project");
  if (projectId && isValidUUID(projectId)) return { scopeType: "project", scopeId: projectId };

  const taskId = url.searchParams.get("task");
  if (taskId && isValidUUID(taskId)) return { scopeType: "task", scopeId: taskId };

  return null;
}

async function scopedTargetBelongsToTeam(
  pool: PgPool,
  teamId: string,
  scope: { scopeType: "project" | "task"; scopeId: string },
): Promise<boolean> {
  const sql =
    scope.scopeType === "project"
      ? `SELECT EXISTS (
           SELECT 1 FROM projects
            WHERE id = $1 AND team_id = $2 AND status = 'active'
         ) AS exists`
      : `SELECT EXISTS (
           SELECT 1 FROM tasks
            WHERE id = $1 AND team_id = $2
         ) AS exists`;
  const result = await pool.query<{ exists: boolean }>(sql, [scope.scopeId, teamId]);
  return result.rows[0]?.exists === true;
}

async function registerOrdinalOAuthClient(
  fetchImpl: typeof fetch,
  redirectUri: string,
): Promise<{ clientId: string } | null> {
  let res: Response;
  try {
    res = await fetchImpl(ORDINAL_CLIENT_REGISTRATION_URL, {
      method: "POST",
      headers: { "content-type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        client_name: "Awesomic Agent Tools",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: ORDINAL_SCOPES.join(" "),
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    console.warn(
      `[mcp-oauth] Ordinal client registration failed: ${err instanceof Error ? err.message : "request failed"}`,
    );
    return null;
  }
  if (!res.ok) {
    console.warn(`[mcp-oauth] Ordinal client registration failed status=${res.status}`);
    return null;
  }

  const json = (await res.json().catch(() => null)) as { client_id?: unknown } | null;
  const clientId = typeof json?.client_id === "string" ? json.client_id.trim() : "";
  if (!clientId) {
    console.warn("[mcp-oauth] Ordinal client registration returned no client_id");
    return null;
  }
  return { clientId };
}

async function consumeState(pool: PgPool, state: string): Promise<McpOAuthStateRow | null> {
  const result = await pool.query<McpOAuthStateRow>(
    `DELETE FROM mcp_oauth_states
      WHERE state = $1 AND expires_at > now()
      RETURNING
        installation_id::text,
        team_id::text,
        user_id::text,
        pkce_verifier,
        redirect_target`,
    [state],
  );
  return result.rows[0] ?? null;
}

async function exchangeOAuthToken(
  fetchImpl: typeof fetch,
  cfg: McpOAuthConfig,
  code: string,
  verifier: string,
): Promise<McpOAuthTokenResult> {
  const body = new URLSearchParams({
    client_id: cfg.clientId,
    code,
    code_verifier: verifier,
    grant_type: "authorization_code",
    redirect_uri: cfg.redirectUri,
  });
  if (cfg.clientSecret) body.set("client_secret", cfg.clientSecret);
  let res: Response;
  try {
    res = await fetchImpl(cfg.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    console.warn(
      `[mcp-oauth] ${cfg.displayName} token exchange failed: ${err instanceof Error ? err.message : "request failed"}`,
    );
    return { accessToken: null, reason: "token_request_failed", scopes: [] };
  }
  if (!res.ok) {
    console.warn(`[mcp-oauth] ${cfg.displayName} token exchange failed status=${res.status}`);
    return { accessToken: null, reason: `token_${res.status}`, scopes: [] };
  }

  const json = (await res.json().catch(() => null)) as McpOAuthTokenResponse | null;
  if (!json || json.ok === false) {
    return {
      accessToken: null,
      reason: sanitizeReason(json?.error ?? json?.error_description ?? "bad_token_response"),
      scopes: [],
    };
  }
  const accessToken = json.access_token ?? json.authed_user?.access_token ?? null;
  if (!accessToken) return { accessToken: null, reason: "bad_token_response", scopes: [] };

  const figmaIdentity = cfg.providerSlug === "figma" ? await fetchFigmaIdentity(fetchImpl, accessToken) : null;

  return {
    accessToken,
    reason: "ok",
    teamId: json.team?.id,
    teamName: json.team?.name,
    userId: figmaIdentity?.id ?? json.user_id ?? json.authed_user?.id,
    userHandle: figmaIdentity?.handle,
    scopes: splitScopes(json.scope ?? json.authed_user?.scope, cfg.scopes),
  };
}

async function fetchFigmaIdentity(
  fetchImpl: typeof fetch,
  accessToken: string,
): Promise<{ id?: string; handle?: string } | null> {
  try {
    const res = await fetchImpl(FIGMA_ME_URL, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const json = (await res.json().catch(() => null)) as { id?: unknown; handle?: unknown } | null;
    return {
      ...(typeof json?.id === "string" ? { id: json.id } : {}),
      ...(typeof json?.handle === "string" ? { handle: json.handle } : {}),
    };
  } catch {
    return null;
  }
}

function splitScopes(raw: string | undefined, fallback: readonly string[]): string[] {
  return (raw ?? fallback.join(" "))
    .split(/[,\s]+/)
    .map((scope) => scope.trim())
    .filter(Boolean);
}

function formatOAuthScopes(cfg: McpOAuthConfig): string {
  if (cfg.providerSlug === "figma") return formatFigmaOAuthAuthorizeScopes();
  return cfg.providerSlug === "slack" ? cfg.scopes.join(",") : cfg.scopes.join(" ");
}

function settingString(settings: Record<string, unknown> | null | undefined, key: string): string | undefined {
  const value = settings?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function buildDefaultOrdinalRedirectUri(req: Request): string | undefined {
  const configuredBase = process.env.WORKER_BASE_URL?.trim();
  if (configuredBase) return `${configuredBase.replace(/\/$/, "")}/api/mcp/oauth/callback`;

  const origin = trustedRequestOrigin(req);
  return origin ? `${origin}/api/mcp/oauth/callback` : undefined;
}

function isLocalDevelopmentHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".awe");
}

function isPublicAppHost(hostname: string): boolean {
  return PUBLIC_APP_HOSTS.has(hostname.toLowerCase());
}

function trustedRequestOrigin(req: Request): string | undefined {
  const url = new URL(req.url);
  // Host is the routing authority enforced by the edge. Never let a client or
  // intermediary-supplied X-Forwarded-Host override it for OAuth redirects.
  const host = firstHeaderValue(req.headers.get("host")) || url.host;
  const parsed = parseHost(host);
  if (!parsed) return undefined;

  if (isPublicAppHost(parsed.hostname)) return `https://${parsed.host}`;
  if (process.env.NODE_ENV === "production") return undefined;
  if (!isLocalDevelopmentHost(parsed.hostname)) return undefined;

  const protocol = forwardedHttpProtocol(req) ?? url.protocol.slice(0, -1);
  return `${protocol || "http"}://${parsed.host}`;
}

function parseHost(host: string | undefined): { host: string; hostname: string } | null {
  const trimmed = host?.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(`http://${trimmed}`);
    return { host: url.host, hostname: url.hostname };
  } catch {
    return null;
  }
}

function firstHeaderValue(raw: string | null): string | undefined {
  return raw
    ?.split(",")
    .map((part) => part.trim())
    .find(Boolean);
}

function requireTeamAdmin(ctx: AuthContext): asserts ctx is AuthContext & { teamId: string } {
  if (!ctx.teamId) throw new ForbiddenError("You must belong to a team to manage Agent Tools");
  if (ctx.userRole === "admin" || ctx.teamRole === "owner" || ctx.teamRole === "admin") return;
  throw new ForbiddenError("Team admin access is required to manage Agent Tools");
}

function normalizeInstallationId(pathname: string, suffix: string): string {
  const pattern = new RegExp(`^/mcp/installations/([a-f0-9-]{36})${suffix}$`, "i");
  const id = pathname.match(pattern)?.[1];
  if (!id || !isValidUUID(id)) throw new NotFoundError("mcp installation", pathname);
  return id;
}

function safeReturnPath(raw: string | null, fallback: string): string {
  const trimmed = raw?.trim();
  if (!trimmed?.startsWith("/") || trimmed.startsWith("//")) return fallback;
  return trimmed;
}

function uiReturnUrl(req: Request, path: string, queryAppend: Record<string, string>): string {
  const requestOrigin = trustedRequestOrigin(req);
  const base = (
    process.env.UI_BASE_URL ??
    (requestOrigin && !isLocalDevelopmentOrigin(requestOrigin) ? requestOrigin : "http://localhost:5229")
  ).replace(/\/$/, "");
  const safePath = safeReturnPath(path, "/apps");
  const url = new URL(`${base}${safePath}`);
  for (const [key, value] of Object.entries(queryAppend)) url.searchParams.set(key, value);
  return url.toString();
}

function isLocalDevelopmentOrigin(origin: string): boolean {
  try {
    return isLocalDevelopmentHost(new URL(origin).hostname);
  } catch {
    return false;
  }
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function generatePkcePair(): { verifier: string; challenge: string } {
  const verifier = base64UrlEncode(randomBytes(32));
  const challenge = base64UrlEncode(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

function sanitizeReason(reason: string): string {
  return reason.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 50) || "token_error";
}
