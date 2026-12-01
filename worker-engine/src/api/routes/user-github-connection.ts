import {
  generateOAuthState,
  generatePkcePair,
  normalizeReturnTo,
  OAUTH_STATE_TTL_SECONDS,
  type OAuthStateStore,
  oauthStateKey,
} from "@/auth/oauth/oauth-core.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  deleteUserGithubConnection,
  fetchGithubAccount,
  type GithubOAuthConfig,
  getUserGithubConnection,
  hasGithubAppInstallation,
  loadGithubOAuthConfig,
  revokeGithubTokenGrant,
  saveUserGithubConnection,
  type UserGithubConnectionView,
} from "@/integrations/user-github-connection.ts";
import { decodeSomicSecretEncryptionKey } from "@/secrets/key-material.ts";
import { createLogger } from "@/shared/logger.ts";
import { type AuthContext, createAuthMiddleware } from "../middleware/auth.ts";
import { withErrorHandler } from "../middleware/error-handler.ts";
import { jsonResponse } from "../utils.ts";

/**
 * Apps → GitHub → Your GitHub: the signed-in user connects their own GitHub
 * through Awesomic's GitHub App (user authorization, PKCE). The resulting user
 * token is what their turns push and open pull requests with.
 */
export const USER_GITHUB_CONNECTION_PATH = "/me/github-connection";
export const USER_GITHUB_OAUTH_START_PATH = `${USER_GITHUB_CONNECTION_PATH}/oauth/start`;
/** Register this path, under `/api`, as a callback URL on the GitHub App. */
export const USER_GITHUB_OAUTH_CALLBACK_PATH = `${USER_GITHUB_CONNECTION_PATH}/oauth/callback`;

const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const STATE_PROVIDER = "github-user";
/** Where the browser lands when the state is gone and its own return path with it. */
const FALLBACK_RETURN_PATH = "/explore?type=apps";

const log = createLogger("user-github-oauth");

interface StateRecord {
  userId: string;
  verifier: string;
  returnTo: string;
}

function parseStateRecord(raw: string | null): StateRecord | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    const { userId, verifier, returnTo } = value;
    if (typeof userId !== "string" || typeof verifier !== "string" || typeof returnTo !== "string") return null;
    if (!userId || !verifier) return null;
    return { userId, verifier, returnTo: normalizeReturnTo(returnTo) };
  } catch {
    return null;
  }
}

/**
 * Send the browser back into the UI. The Location is origin-relative, so it
 * resolves against the host the person is on (`/api` is served from the UI
 * origin), and carries only a fixed outcome code — never a token or profile.
 */
function backToUi(path: string, outcome: { github: "connected" } | { github: "failed"; reason: string }): Response {
  let url = new URL(normalizeReturnTo(path), "http://ui.invalid");
  // Resolving dot segments can turn an accepted "/.//evil.example" into a
  // protocol-relative "//evil.example"; never emit a Location that leaves the origin.
  if (url.pathname.startsWith("//")) url = new URL(FALLBACK_RETURN_PATH, "http://ui.invalid");
  for (const [key, value] of Object.entries(outcome)) url.searchParams.set(key, value);
  return new Response(null, {
    status: 302,
    headers: { Location: `${url.pathname}${url.search}${url.hash}`, "Cache-Control": "no-store" },
  });
}

function reasonCode(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 50) || "unknown";
}

type TokenExchange = { ok: true; token: string } | { ok: false; reason: string };

/**
 * Trade the one-time code for the person's user token. GitHub answers a bad
 * code with HTTP 200 and an `error` field, so both shapes are checked. A token
 * that expires means the App was left on GitHub's default 8-hour user tokens:
 * refuse it here, loudly, rather than store a connection that quietly stops
 * working after 8 hours.
 */
async function exchangeCode(
  fetchImpl: typeof fetch,
  cfg: GithubOAuthConfig,
  code: string,
  verifier: string,
): Promise<TokenExchange> {
  let response: Response;
  try {
    response = await fetchImpl(GITHUB_TOKEN_URL, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        code,
        redirect_uri: cfg.redirectUri,
        code_verifier: verifier,
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    log.warn("GitHub token exchange request failed", { error: err instanceof Error ? err.message : String(err) });
    return { ok: false, reason: "token_request_failed" };
  }
  // Never log the body: it carries the token on success and can echo the code on failure.
  if (!response.ok) return { ok: false, reason: `token_http_${response.status}` };
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return { ok: false, reason: "bad_token_response" };
  if (typeof body.error === "string" && body.error) return { ok: false, reason: reasonCode(body.error) };
  if (typeof body.access_token !== "string" || !body.access_token) return { ok: false, reason: "bad_token_response" };
  if (body.expires_in !== undefined || body.refresh_token !== undefined) {
    log.error("GitHub App issues expiring user tokens; opt out under the App's Optional features", {
      client_id: cfg.clientId,
    });
    return { ok: false, reason: "token_expires" };
  }
  return { ok: true, token: body.access_token };
}

interface UserGithubConnectionDeps {
  pool: PgPool;
  stateStore: OAuthStateStore;
  fetchImpl?: typeof fetch;
  loadConfig?: () => GithubOAuthConfig | null;
  log?: Pick<ReturnType<typeof createLogger>, "warn">;
}

function wire(view: UserGithubConnectionView | null, cfg: GithubOAuthConfig | null) {
  return {
    connection: view
      ? {
          status: view.status,
          github_login: view.githubLogin,
          token_last4: view.tokenLast4,
          connected_at: view.connectedAt,
          updated_at: view.updatedAt,
        }
      : null,
    oauth_available: cfg !== null,
    install_url: cfg?.installUrl ?? null,
  };
}

/** Every handler reads and writes only `ctx.userId`'s own row. */
export function createUserGithubConnectionHandlers(deps: UserGithubConnectionDeps) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const loadConfig = deps.loadConfig ?? (() => loadGithubOAuthConfig());

  /** A failed check keeps the old path: the connection is saved and "Choose repositories" stays on its page. */
  async function installationReachable(token: string, userId: string): Promise<boolean> {
    try {
      return await hasGithubAppInstallation(token, fetchImpl);
    } catch (error) {
      (deps.log ?? log).warn("GitHub installation check failed after authorization", {
        error_name: error instanceof Error ? error.name : "UnknownError",
        // Status or shape only: the message never carries the token or a response body.
        error: error instanceof Error ? error.message : String(error),
        user_id: userId,
      });
      return true;
    }
  }

  return {
    async get(_req: Request, ctx: AuthContext): Promise<Response> {
      return jsonResponse(wire(await getUserGithubConnection(deps.pool, ctx.userId), loadConfig()));
    },

    /** A top-level browser navigation: always answers with a redirect. */
    async oauthStart(req: Request, ctx: AuthContext): Promise<Response> {
      const returnTo = normalizeReturnTo(new URL(req.url).searchParams.get("return_to"));
      const cfg = loadConfig();
      if (!cfg) return backToUi(returnTo, { github: "failed", reason: "not_configured" });
      try {
        decodeSomicSecretEncryptionKey();
      } catch {
        return backToUi(returnTo, { github: "failed", reason: "encryption_not_configured" });
      }
      const state = generateOAuthState();
      const { verifier, challenge } = generatePkcePair();
      const record: StateRecord = { userId: ctx.userId, verifier, returnTo };
      await deps.stateStore.set(
        oauthStateKey(STATE_PROVIDER, state),
        JSON.stringify(record),
        "EX",
        OAUTH_STATE_TTL_SECONDS,
      );
      const authorize = new URL(GITHUB_AUTHORIZE_URL);
      authorize.searchParams.set("client_id", cfg.clientId);
      authorize.searchParams.set("redirect_uri", cfg.redirectUri);
      authorize.searchParams.set("state", state);
      authorize.searchParams.set("code_challenge", challenge);
      authorize.searchParams.set("code_challenge_method", "S256");
      return Response.redirect(authorize.toString(), 302);
    },

    /**
     * GitHub → the person's browser → here, with their Studio session. The
     * state is consumed exactly once and must belong to the signed-in user, so
     * a link someone else started cannot attach a victim's GitHub to the
     * starter's Studio account.
     */
    async oauthCallback(req: Request, ctx: AuthContext): Promise<Response> {
      const url = new URL(req.url);
      const state = url.searchParams.get("state");
      const record = state
        ? parseStateRecord(await deps.stateStore.getdel(oauthStateKey(STATE_PROVIDER, state)))
        : null;
      if (!record) return backToUi(FALLBACK_RETURN_PATH, { github: "failed", reason: "state_expired" });
      if (record.userId !== ctx.userId) {
        log.warn("GitHub OAuth state belongs to another user", { user_id: ctx.userId });
        return backToUi(FALLBACK_RETURN_PATH, { github: "failed", reason: "state_mismatch" });
      }
      const githubError = url.searchParams.get("error");
      if (githubError) return backToUi(record.returnTo, { github: "failed", reason: reasonCode(githubError) });
      const code = url.searchParams.get("code");
      if (!code) return backToUi(record.returnTo, { github: "failed", reason: "missing_code" });
      const cfg = loadConfig();
      if (!cfg) return backToUi(record.returnTo, { github: "failed", reason: "not_configured" });

      const exchanged = await exchangeCode(fetchImpl, cfg, code, record.verifier);
      if (!exchanged.ok) return backToUi(record.returnTo, { github: "failed", reason: exchanged.reason });
      let account: Awaited<ReturnType<typeof fetchGithubAccount>>;
      try {
        account = await fetchGithubAccount(exchanged.token, fetchImpl);
      } catch (err) {
        log.warn("GitHub account lookup failed after authorization", {
          error: err instanceof Error ? err.message : String(err),
        });
        return backToUi(record.returnTo, { github: "failed", reason: "account_unreadable" });
      }
      const saved = await saveUserGithubConnection(deps.pool, ctx.userId, exchanged.token, account);
      if (!saved) {
        try {
          await revokeGithubTokenGrant(exchanged.token, cfg, fetchImpl);
        } catch (error) {
          (deps.log ?? log).warn("GitHub grant revoke failed after connection rejection", {
            error_name: error instanceof Error ? error.name : "UnknownError",
            user_id: ctx.userId,
          });
        }
        return backToUi(record.returnTo, { github: "failed", reason: "account_unavailable" });
      }
      if (!(await installationReachable(exchanged.token, ctx.userId))) {
        // Connect once: the App's Setup URL brings the person back to Studio after they pick repositories.
        return new Response(null, { status: 302, headers: { Location: cfg.installUrl, "Cache-Control": "no-store" } });
      }
      return backToUi(record.returnTo, { github: "connected" });
    },

    async remove(_req: Request, ctx: AuthContext): Promise<Response> {
      return jsonResponse({
        disconnected: await deleteUserGithubConnection(deps.pool, ctx.userId, {
          fetchImpl,
          loadConfig,
          log: deps.log ?? log,
        }),
      });
    },
  };
}

export function createUserGithubConnectionRoutes(pool: PgPool, stateStore: OAuthStateStore) {
  const handlers = createUserGithubConnectionHandlers({ pool, stateStore });
  const { withAuth } = createAuthMiddleware(pool);
  return {
    get: withErrorHandler(withAuth(handlers.get)),
    oauthStart: withErrorHandler(withAuth(handlers.oauthStart)),
    oauthCallback: withErrorHandler(withAuth(handlers.oauthCallback)),
    remove: withErrorHandler(withAuth(handlers.remove)),
  };
}
