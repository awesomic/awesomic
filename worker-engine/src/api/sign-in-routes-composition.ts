import type Redis from "ioredis";
import type { PgPool } from "@/db/pool.ts";
import { parsePublicAppUrl } from "@/shared/config.ts";
import { createAuthMiddleware } from "./middleware/auth.ts";
import { withErrorHandler } from "./middleware/error-handler.ts";
import { createAccountSessionRoutes } from "./routes/account-sessions.ts";
import { createQrLoginRoutes } from "./routes/qr-login.ts";
import { createVerifyAccessHandlers } from "./routes/verify-access.ts";

// Sync too: the open-source edition's Marketplace stub answers 404 not-installed without awaiting.
type PublicRouteHandler = (req: Request) => Promise<Response> | Response;

/**
 * Sign-in without the password form: social login (the Marketplace broker and the direct
 * providers), "Verify your access" for a claimed account and QR sign-in, plus the signed-in
 * person's own devices (Settings › Account). Route entries live in `server-route-sign-in-entries.ts`.
 * The social routes are public with no `withAuth`: their callback establishes the session.
 */
export function createSignInRoutesComposition(deps: {
  pool: PgPool;
  redis: Redis;
  config: { publicAppUrl?: string };
  auth: {
    issueSession: (req: Request, userId: string) => Promise<Response>;
    handleSocialStart: PublicRouteHandler;
    handleSocialCallback: PublicRouteHandler;
    handleSocialStatus: PublicRouteHandler;
    handleDirectOAuthStart: PublicRouteHandler;
    handleDirectOAuthCallback: PublicRouteHandler;
    handleNativeLoginExchange: PublicRouteHandler;
    handleEmailConfirm: PublicRouteHandler;
  };
}) {
  const { auth } = deps;
  const { withAuth } = createAuthMiddleware(deps.pool);
  const verifyAccess = createVerifyAccessHandlers(deps.pool);
  const qrLogin = createQrLoginRoutes(
    {
      pool: deps.pool,
      redis: deps.redis,
      appOrigin: parsePublicAppUrl(deps.config.publicAppUrl),
      issueSession: auth.issueSession,
    },
    { withErrorHandler, withAuth },
  );
  return {
    routeScope: {
      wrappedSocialOAuthStart: withErrorHandler(auth.handleSocialStart),
      wrappedSocialOAuthCallback: withErrorHandler(auth.handleSocialCallback),
      wrappedSocialOAuthStatus: withErrorHandler(auth.handleSocialStatus),
      wrappedDirectOAuthStart: withErrorHandler(auth.handleDirectOAuthStart),
      wrappedDirectOAuthCallback: withErrorHandler(auth.handleDirectOAuthCallback),
      wrappedNativeLoginExchange: withErrorHandler(auth.handleNativeLoginExchange),
      wrappedEmailConfirm: withErrorHandler(auth.handleEmailConfirm),
      wrappedVerifyAccessStatus: withErrorHandler(verifyAccess.handleVerifyAccessStatus),
      wrappedVerifyAccessResend: withErrorHandler(verifyAccess.handleVerifyAccessResend),
      ...qrLogin,
      ...createAccountSessionRoutes(deps.pool, { withErrorHandler, withAuth }),
    },
  };
}
