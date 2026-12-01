import type Redis from "ioredis";
import { jsonResponse, readSensitiveJsonBody } from "@/api/utils.ts";
import { makeDirectLoginAdapter } from "@/auth/oauth/direct-login-providers.ts";
import {
  buildEmailConfirmationCookie,
  consumePendingEmailConfirmation,
  deletePendingEmailConfirmation,
  isEmailConfirmationToken,
  parseEmailConfirmationRecord,
  readEmailConfirmationCookie,
  sha256Hex,
} from "@/auth/oauth/email-confirmation.ts";
import { normalizeReturnTo, resolveOAuthProfile, socialAccountCreationAllowed } from "@/auth/oauth/oauth-core.ts";
import type { PgPool } from "@/db/pool.ts";
import { ValidationError } from "@/shared/errors.ts";
import { directLoginReady } from "./direct-oauth.ts";

export { EMAIL_CONFIRM_PATH } from "./email-confirm-constants.ts";

function expired(): Response {
  return jsonResponse({ error: "expired" }, 410);
}

function refusal(reason: string): Response {
  const status = reason === "account_disabled" ? 403 : reason === "invite_required" ? 403 : 409;
  return jsonResponse({ error: reason }, status);
}

export function createEmailConfirmHandler(deps: {
  pool: PgPool;
  redis?: Redis;
  socialLoginEnabled: boolean;
  allowNewUsers: boolean;
  installRequired?: () => Promise<boolean>;
  issueSession: (req: Request, userId: string, returnTo: string, accountCreated: boolean) => Promise<Response>;
  recordAccountCreated?: (client: Pick<PgPool, "query">, req: Request, userId: string) => Promise<void>;
}) {
  return async function handleEmailConfirm(req: Request): Promise<Response> {
    if (!deps.socialLoginEnabled || !deps.redis) return jsonResponse({ error: "not_found" }, 404);
    const ready = directLoginReady("facebook", deps.redis);
    if (!ready) return jsonResponse({ error: "not_found" }, 404);

    let body: unknown;
    try {
      body = await readSensitiveJsonBody(req, { maxBytes: 1024 });
    } catch (error) {
      if (error instanceof ValidationError) return jsonResponse({ error: "invalid_request" }, 400);
      throw error;
    }
    const token =
      body && typeof body === "object" && !Array.isArray(body) ? (body as { token?: unknown }).token : undefined;
    if (!isEmailConfirmationToken(token)) return jsonResponse({ error: "invalid_request" }, 400);

    const tokenHash = sha256Hex(token);
    const binding = readEmailConfirmationCookie(req);
    const consumed = await consumePendingEmailConfirmation(deps.redis, tokenHash, binding ? sha256Hex(binding) : "");
    if (consumed.status !== "consumed") {
      return consumed.status === "mismatch" ? jsonResponse({ error: "other_browser" }, 409) : expired();
    }
    const record = parseEmailConfirmationRecord(consumed.raw);
    if (!record) return expired();
    await deletePendingEmailConfirmation(deps.redis, record, tokenHash);

    const adapter = makeDirectLoginAdapter(
      "facebook",
      new URL("/api/auth/facebook/callback", ready.appOrigin).toString(),
    );
    return resolveOAuthProfile({
      adapter,
      pool: deps.pool,
      appOrigin: ready.appOrigin,
      profile: {
        sub: record.sub,
        email: record.email,
        name: record.name ?? undefined,
        emailVerified: true,
      },
      stateRecord: { verifier: "mailbox-confirmed", returnTo: record.returnTo },
      returnTo: normalizeReturnTo(record.returnTo),
      quiet: false,
      proveUnverifiedIdentityAccount: false,
      refusal,
      refuse: (query) => refusal(query.reason ?? query.facebook ?? "provider_error"),
      fail: refusal,
      allowNewUsers: await socialAccountCreationAllowed(deps.allowNewUsers, deps.installRequired),
      issueSession: async (userId, _redirectTo, accountCreated) => {
        const response = await deps.issueSession(req, userId, normalizeReturnTo(record.returnTo), accountCreated);
        response.headers.append("Set-Cookie", buildEmailConfirmationCookie(req, "", 0));
        return response;
      },
      ...(deps.recordAccountCreated
        ? {
            recordAccountCreated: (client: Pick<PgPool, "query">, userId: string) =>
              deps.recordAccountCreated?.(client, req, userId) ?? Promise.resolve(),
          }
        : {}),
    });
  };
}
