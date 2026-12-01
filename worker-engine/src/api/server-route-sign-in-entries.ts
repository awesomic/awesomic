import { DIRECT_LOGIN_PROVIDERS } from "@/auth/oauth/direct-login-providers.ts";
import type { AuthContext } from "./middleware/auth.ts";
import type { RouteEntry } from "./route-registry.ts";
import { ACCOUNT_SESSIONS_PATHS } from "./routes/account-sessions.ts";
import { EMAIL_CONFIRM_PATH } from "./routes/email-confirm.ts";
import { NATIVE_LOGIN_EXCHANGE_PATH } from "./routes/native-login-exchange.ts";
import { QR_LOGIN_PATHS } from "./routes/qr-login.ts";
import type { ServerRouteEntriesScope } from "./server-route-entries.ts";

/**
 * Sign-in without the password form (`sign-in-routes-composition.ts`).
 * Direct social login (`routes/direct-oauth.ts`): public — the user has no session yet; the
 * callback issues it. The Marketplace broker's routes stay in `server-route-entries.ts`.
 * QR sign-in (`routes/qr-login.ts`): the requester side is public — that device has no
 * session yet; `complete` issues one and is listed in `SESSION_ISSUING_PATHS`. The
 * approver side needs a signed-in, non-impersonated session.
 * Devices (`routes/account-sessions.ts`): the caller's own sessions, signed-in and
 * non-impersonated.
 */
export function buildSignInRouteEntries(
  scope: ServerRouteEntriesScope,
): Array<RouteEntry<AuthContext> | false | null | undefined> {
  const {
    wrappedDirectOAuthStart,
    wrappedDirectOAuthCallback,
    wrappedNativeLoginExchange,
    wrappedEmailConfirm,
    wrappedVerifyAccessStatus,
    wrappedVerifyAccessResend,
    wrappedQrLoginCreateRequest,
    wrappedQrLoginClaimOffer,
    wrappedQrLoginRequestStatus,
    wrappedQrLoginComplete,
    wrappedQrLoginInspectApproval,
    wrappedQrLoginDecideApproval,
    wrappedQrLoginCreateOffer,
    wrappedQrLoginInspectOffer,
    wrappedQrLoginOfferStatus,
    wrappedAccountSessionsList,
    wrappedAccountSessionsRevoke,
    wrappedAccountSessionsSignOutOthers,
  } = scope;
  const p = QR_LOGIN_PATHS;
  const devices = ACCOUNT_SESSIONS_PATHS;
  return [
    // Direct Google/LinkedIn/Facebook login — PUBLIC like the broker's. One explicit path pair per
    // provider (the closed list), so no other `/auth/<x>/start` can reach the handler. Each provider
    // is inert until its own credentials + PUBLIC_APP_URL are set.
    ...DIRECT_LOGIN_PROVIDERS.flatMap((provider): RouteEntry<AuthContext>[] => [
      {
        id: `auth.${provider}.start`,
        method: "GET",
        path: `/auth/${provider}/start`,
        access: "public",
        handler: wrappedDirectOAuthStart,
      },
      {
        id: `auth.${provider}.callback`,
        method: "GET",
        path: `/auth/${provider}/callback`,
        access: "public",
        handler: wrappedDirectOAuthCallback,
      },
    ]),
    {
      id: "auth.native.exchange",
      method: "POST",
      path: NATIVE_LOGIN_EXCHANGE_PATH,
      access: "public",
      handler: wrappedNativeLoginExchange,
    },
    {
      id: "auth.email-confirm",
      method: "POST",
      path: EMAIL_CONFIRM_PATH,
      access: "public",
      handler: wrappedEmailConfirm,
    },
    // "Verify your access" for an account a Marketplace sync claimed — PUBLIC (the claim revoked
    // every session). Neither answer tells an unknown email from an unclaimed one.
    {
      id: "auth.verify-access.status",
      method: "POST",
      path: "/auth/verify-access/status",
      access: "public",
      handler: wrappedVerifyAccessStatus,
    },
    {
      id: "auth.verify-access.resend",
      method: "POST",
      path: "/auth/verify-access/resend",
      access: "public",
      handler: wrappedVerifyAccessResend,
    },
    {
      id: "auth.qr.requests.create",
      method: "POST",
      path: p.requests,
      access: "public",
      handler: wrappedQrLoginCreateRequest,
    },
    {
      id: "auth.qr.requests.claim",
      method: "POST",
      path: p.claim,
      access: "public",
      handler: wrappedQrLoginClaimOffer,
    },
    {
      id: "auth.qr.requests.status",
      method: "GET",
      path: p.request,
      access: "public",
      handler: wrappedQrLoginRequestStatus,
    },
    {
      id: "auth.qr.requests.complete",
      method: "POST",
      path: p.complete,
      access: "public",
      handler: wrappedQrLoginComplete,
    },
    {
      id: "auth.qr.approvals.inspect",
      method: "POST",
      path: p.approvalsInspect,
      access: "auth",
      handler: wrappedQrLoginInspectApproval,
    },
    {
      id: "auth.qr.approvals.decide",
      method: "POST",
      path: p.approvals,
      access: "auth",
      handler: wrappedQrLoginDecideApproval,
    },
    { id: "auth.qr.offers.create", method: "POST", path: p.offers, access: "auth", handler: wrappedQrLoginCreateOffer },
    {
      id: "auth.qr.offers.inspect",
      method: "POST",
      path: p.offersInspect,
      access: "public",
      handler: wrappedQrLoginInspectOffer,
    },
    { id: "auth.qr.offers.status", method: "GET", path: p.offer, access: "auth", handler: wrappedQrLoginOfferStatus },
    {
      id: "auth.sessions.list",
      method: "GET",
      path: devices.list,
      access: "auth",
      handler: wrappedAccountSessionsList,
    },
    {
      id: "auth.sessions.revoke",
      method: "DELETE",
      path: devices.session,
      access: "auth",
      handler: wrappedAccountSessionsRevoke,
    },
    {
      id: "auth.sessions.sign-out-others",
      method: "POST",
      path: devices.signOutOthers,
      access: "auth",
      handler: wrappedAccountSessionsSignOutOthers,
    },
  ];
}
