import {
  generateOAuthState,
  generatePkcePair,
  OAUTH_STATE_TTL_SECONDS,
  type OAuthStateStore,
  oauthStateKey,
} from "@/auth/oauth/oauth-core.ts";
import { requireRealAdmin } from "@/auth/require-real-admin.ts";
import {
  AWESOMIC_CONNECT_CALLBACK_PATH,
  AwesomicCallError,
  type AwesomicTarget,
  buildAwesomicAuthorizeUrl,
  exchangeAwesomicCode,
  registerAwesomicInstance,
  registerAwesomicOAuthClient,
  revokeAwesomicToken,
  runAwesomicPreflight,
} from "@/awesomic-cloud/client.ts";
import {
  type AwesomicConnection,
  markAwesomicDisconnected,
  readAwesomicConnection,
  readAwesomicRefreshToken,
  saveAwesomicConnected,
} from "@/awesomic-cloud/connection-store.ts";
import { forgetAwesomicAccess, rememberAwesomicAccess } from "@/awesomic-cloud/session.ts";
import type { PgPool } from "@/db/pool.ts";
import { isTeamSecretCryptoConfigured } from "@/secrets/team-secrets.ts";
import { readAppVersion } from "@/shared/app-version.ts";
import { ForbiddenError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import type { AuthContext } from "../middleware/auth.ts";
import { jsonResponse, readJsonBody } from "../utils.ts";

/** Settings → Awesomic and the first-run Connect step read and drive this Studio's one connection. */
export const AWESOMIC_CONNECTION_PATH = "/awesomic/connection";
export const AWESOMIC_PREFLIGHT_PATH = "/awesomic/connect/preflight";
export const AWESOMIC_CONNECT_START_PATH = "/awesomic/connect/start";
export const AWESOMIC_CONNECT_SKIP_PATH = "/awesomic/connect/skip";
export { AWESOMIC_CONNECT_CALLBACK_PATH };

/** The only pages a Connect may return to (mirrored in `ui/src/lib/awesomic-paths.ts`). */
const RETURN_PATHS = ["/connect-awesomic", "/settings/awesomic"] as const;
const STATE_PROVIDER = "awesomic-connect";
const log = createLogger("awesomic-connect");

export interface AwesomicConnectionDeps {
  readonly pool: PgPool;
  readonly stateStore: OAuthStateStore;
  readonly awesomicUrl: string | null;
  readonly publicAppUrl: string;
  readonly fetchImpl?: typeof fetch;
}

interface StateRecord {
  userId: string;
  verifier: string;
  clientId: string;
  returnTo: (typeof RETURN_PATHS)[number];
}

function parseStateRecord(raw: string | null): StateRecord | null {
  try {
    const value = raw ? (JSON.parse(raw) as Partial<StateRecord>) : null;
    const returnTo = RETURN_PATHS.find((path) => path === value?.returnTo);
    if (!value || !returnTo || !value.userId || !value.verifier || !value.clientId) return null;
    return { userId: value.userId, verifier: value.verifier, clientId: value.clientId, returnTo };
  } catch {
    return null;
  }
}

const IMPERSONATION_REFUSAL = "An impersonated session cannot change the Awesomic connection";

function isRealAdmin(ctx: AuthContext): boolean {
  try {
    requireRealAdmin(ctx, IMPERSONATION_REFUSAL);
    return true;
  } catch (error) {
    if (error instanceof ForbiddenError) return false;
    throw error;
  }
}

/** Origin-relative redirect carrying only a fixed outcome; never a token or code. */
function backTo(path: string, outcome: "connected" | "failed", reason?: string): Response {
  const query = new URLSearchParams({ awesomic: outcome, ...(reason ? { reason } : {}) });
  return new Response(null, { status: 302, headers: { Location: `${path}?${query}`, "Cache-Control": "no-store" } });
}

function view(connection: AwesomicConnection, ctx: AuthContext, awesomicUrl: string) {
  // Same answer as the guard on every action, so an impersonated admin is not offered what it cannot do.
  const admin = isRealAdmin(ctx);
  return {
    enabled: true,
    awesomic_url: awesomicUrl,
    status: connection.status,
    can_manage: admin,
    // No current reader: the forced first-run Connect step is gone (#5493). Kept for one release
    // because the previous UI bundle, still open in tabs during an update, requires the field.
    step_required: admin && connection.status === "pending",
    team_id: connection.teamId,
    connected_by: admin ? connection.connectedBy : null,
    connected_at: connection.connectedAt,
    last_content_sync_at: connection.lastContentSyncAt,
  };
}

export function createAwesomicConnectionHandlers(deps: AwesomicConnectionDeps) {
  const { awesomicUrl } = deps;

  async function target(): Promise<AwesomicTarget & { awesomicUrl: string }> {
    if (!awesomicUrl) throw new ForbiddenError("Awesomic is not available on this Studio");
    const { instanceId } = await readAwesomicConnection(deps.pool);
    return { awesomicUrl, instanceId, fetchImpl: deps.fetchImpl };
  }

  return {
    async get(_req: Request, ctx: AuthContext): Promise<Response> {
      if (!awesomicUrl) return jsonResponse({ enabled: false });
      return jsonResponse(view(await readAwesomicConnection(deps.pool), ctx, awesomicUrl));
    },

    async preflight(_req: Request, ctx: AuthContext): Promise<Response> {
      requireRealAdmin(ctx, IMPERSONATION_REFUSAL);
      return jsonResponse(await runAwesomicPreflight(await target(), deps.publicAppUrl));
    },

    /** Pre-flight, then the authorize URL the browser opens; a failed pre-flight answers its reason. */
    async start(req: Request, ctx: AuthContext): Promise<Response> {
      requireRealAdmin(ctx, IMPERSONATION_REFUSAL);
      const body = await readJsonBody<{ return_to?: unknown }>(req).catch(() => ({ return_to: undefined }));
      const returnTo = RETURN_PATHS.find((path) => path === body.return_to) ?? RETURN_PATHS[0];
      const cloud = await target();
      const preflight = await runAwesomicPreflight(cloud, deps.publicAppUrl);
      if (!preflight.ok) return jsonResponse(preflight);
      if (!isTeamSecretCryptoConfigured()) return jsonResponse({ ok: false, reason: "encryption_not_configured" });
      // A fresh OAuth client per attempt: Awesomic dates "account created during this Connect" from it.
      let clientId: string;
      try {
        clientId = await registerAwesomicOAuthClient(cloud, deps.publicAppUrl);
      } catch (error) {
        if (error instanceof AwesomicCallError) return jsonResponse({ ok: false, reason: "unreachable" });
        throw error;
      }
      const state = generateOAuthState();
      const { verifier, challenge } = generatePkcePair();
      const record: StateRecord = { userId: ctx.userId, verifier, clientId, returnTo };
      await deps.stateStore.set(
        oauthStateKey(STATE_PROVIDER, state),
        JSON.stringify(record),
        "EX",
        OAUTH_STATE_TTL_SECONDS,
      );
      const authorizeUrl = buildAwesomicAuthorizeUrl({
        awesomicUrl: cloud.awesomicUrl,
        clientId,
        publicAppUrl: deps.publicAppUrl,
        state,
        codeChallenge: challenge,
      });
      return jsonResponse({ ok: true, authorize_url: authorizeUrl });
    },

    /** Awesomic → the admin's browser → here. Every failure returns to the step with "Try again". */
    async callback(req: Request, ctx: AuthContext): Promise<Response> {
      const url = new URL(req.url);
      const state = url.searchParams.get("state");
      const record = state
        ? parseStateRecord(await deps.stateStore.getdel(oauthStateKey(STATE_PROVIDER, state)))
        : null;
      if (!record) return backTo(RETURN_PATHS[0], "failed", "state_expired");
      if (record.userId !== ctx.userId || !isRealAdmin(ctx)) return backTo(record.returnTo, "failed", "state_mismatch");
      if (url.searchParams.get("error")) return backTo(record.returnTo, "failed", "not_approved");
      const code = url.searchParams.get("code");
      if (!code) return backTo(record.returnTo, "failed", "missing_code");
      try {
        const cloud = await target();
        const tokens = await exchangeAwesomicCode(cloud, {
          clientId: record.clientId,
          code,
          codeVerifier: record.verifier,
          publicAppUrl: deps.publicAppUrl,
        });
        const registered = await registerAwesomicInstance(cloud, tokens.accessToken, {
          origin: new URL(deps.publicAppUrl).origin,
          version: readAppVersion(),
        });
        if (registered.instance_id !== cloud.instanceId) throw new AwesomicCallError("rejected", "register");
        await saveAwesomicConnected(deps.pool, {
          teamId: registered.team_id,
          oauthClientId: record.clientId,
          refreshToken: tokens.refreshToken,
          userId: ctx.userId,
        });
        rememberAwesomicAccess(cloud.instanceId, tokens);
        return backTo(record.returnTo, "connected");
      } catch (error) {
        if (!(error instanceof AwesomicCallError)) throw error;
        log.warn("Awesomic Connect did not finish", {
          event: "awesomic.connect_failed",
          step: error.step,
          kind: error.kind,
        });
        return backTo(record.returnTo, "failed", error.kind);
      }
    },

    /** "Continue without Awesomic": the step stops showing; the banner stays. */
    async skip(_req: Request, ctx: AuthContext): Promise<Response> {
      requireRealAdmin(ctx, IMPERSONATION_REFUSAL);
      const cloud = await target();
      const connection = await readAwesomicConnection(deps.pool);
      if (connection.status === "pending") await markAwesomicDisconnected(deps.pool);
      return jsonResponse(view(await readAwesomicConnection(deps.pool), ctx, cloud.awesomicUrl));
    },

    /** Revokes the grant on Awesomic when reachable, and always forgets the token here. */
    async disconnect(_req: Request, ctx: AuthContext): Promise<Response> {
      requireRealAdmin(ctx, IMPERSONATION_REFUSAL);
      const cloud = await target();
      const stored = await readAwesomicRefreshToken(deps.pool);
      if (stored) {
        await revokeAwesomicToken(cloud, stored.refreshToken).catch((error) =>
          log.warn("Awesomic revoke failed; disconnecting locally", {
            event: "awesomic.revoke_failed",
            kind: error instanceof AwesomicCallError ? error.kind : "error",
          }),
        );
      }
      await markAwesomicDisconnected(deps.pool);
      forgetAwesomicAccess();
      return jsonResponse(view(await readAwesomicConnection(deps.pool), ctx, cloud.awesomicUrl));
    },
  };
}
