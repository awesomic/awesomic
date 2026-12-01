import { OAuthRequestError } from "./contracts.ts";

/**
 * Why an MCP OAuth authorize-context request was refused (issue #4568).
 *
 * Several reasons deliberately share one public response (unknown client and a
 * redirect mismatch are both `invalid client or redirect_uri`), so the reason
 * exists only in the server log. Codes are a wire contract for operators'
 * log searches: rename none, add new ones at the end.
 */
export const AUTHORIZE_CONTEXT_REJECTION_REASONS = [
  "client_not_found",
  "redirect_mismatch",
  "unsupported_response_type",
  "pkce_method_unsupported",
  "pkce_challenge_invalid",
  "invalid_scope",
  "invalid_resource",
  "server_error",
] as const;
export type AuthorizeContextRejectionReason = (typeof AUTHORIZE_CONTEXT_REJECTION_REASONS)[number];

export const AUTHORIZE_CONTEXT_REJECTED_EVENT = "connect_oauth_authorize_context_rejected";
export const AUTHORIZE_CONTEXT_ROUTE = "GET /connect/oauth/authorize-context";

/** An authorize-context validation failure that carries its log reason beside the unchanged OAuth error. */
export class AuthorizeContextRejection extends OAuthRequestError {
  constructor(
    readonly reason: AuthorizeContextRejectionReason,
    code: string,
    message: string,
    status = 400,
  ) {
    super(code, message, status);
  }
}

/** Re-throws a shared validator's OAuth error as a rejection with `reason`; anything else passes through. */
export function rejectAs<T>(reason: AuthorizeContextRejectionReason, validate: () => T): T {
  try {
    return validate();
  } catch (error) {
    if (error instanceof OAuthRequestError && !(error instanceof AuthorizeContextRejection))
      throw new AuthorizeContextRejection(reason, error.code, error.message, error.status);
    throw error;
  }
}

// A request id is caller-supplied header text; only an opaque token shape is safe to log.
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * The one log payload for a refused authorize-context request: reason, status and
 * safe correlation only. It never carries the URL, query, headers, client
 * metadata, redirect URI, state, PKCE values, scopes, resource, or error text.
 */
export function authorizeContextRejectionLog(input: {
  error: unknown;
  status: number;
  requestId: string | null;
  userId: string;
}) {
  const requestId = input.requestId && SAFE_REQUEST_ID.test(input.requestId) ? input.requestId : null;
  return {
    event: AUTHORIZE_CONTEXT_REJECTED_EVENT,
    route: AUTHORIZE_CONTEXT_ROUTE,
    reason: input.error instanceof AuthorizeContextRejection ? input.error.reason : ("server_error" as const),
    status: input.status,
    request_id: requestId,
    user_id: input.userId,
  };
}
