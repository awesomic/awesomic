/**
 * The open-source Studio's HTTP client for Awesomic: the Connect pre-flight, the OAuth calls
 * (dynamic client registration, code and refresh exchange, revoke) against Awesomic's own
 * Connect OAuth server, and the register + heartbeat calls of `awesomic-cloud-wire.ts`.
 * Every call carries `X-Awesomic-Instance`. Tokens never appear in an error or a log line.
 */
import { authorizationMetadata, parseRedirectUri } from "@/connect/oauth/contracts.ts";
import {
  AWESOMIC_HEARTBEAT_PATH,
  AWESOMIC_INSTANCE_HEADER,
  AWESOMIC_REGISTER_PATH,
  type AwesomicHeartbeatRequest,
  type AwesomicHeartbeatResponse,
  type AwesomicRegisterRequest,
  type AwesomicRegisterResponse,
  parseAwesomicHeartbeatResponse,
  parseAwesomicRegisterResponse,
} from "@/shared/awesomic-cloud-wire.ts";

/** What Connect asks for: register this instance and read Awesomic content. Never `read`/`chat`. */
const AWESOMIC_CONNECT_SCOPES = ["instance", "content:read"] as const;
/** Mounted under `/api`; Awesomic sends the admin's browser back here after consent. */
export const AWESOMIC_CONNECT_CALLBACK_PATH = "/awesomic/connect/callback";
const CALL_TIMEOUT_MS = 15_000;
const PREFLIGHT_TIMEOUT_MS = 5_000;

export interface AwesomicTarget {
  readonly awesomicUrl: string;
  readonly instanceId: string;
  readonly fetchImpl?: typeof fetch;
}

/** `offline`: network, TLS, timeout or 5xx. `unauthorized`: the token is gone or revoked. */
type AwesomicCallFailure = "offline" | "unauthorized" | "rejected";

export class AwesomicCallError extends Error {
  constructor(
    readonly kind: AwesomicCallFailure,
    readonly step: string,
    readonly status: number | null = null,
  ) {
    super(`Awesomic ${step} failed: ${kind}${status === null ? "" : ` (HTTP ${status})`}`);
  }
}

export function awesomicCallbackUrl(publicAppUrl: string): string {
  return `${new URL(publicAppUrl).origin}/api${AWESOMIC_CONNECT_CALLBACK_PATH}`;
}

/** Awesomic's OAuth server refuses any other redirect: HTTPS on a named host, or plain HTTP on localhost. */
export function ownUrlCanReceiveConnect(publicAppUrl: string): boolean {
  try {
    const url = parseRedirectUri(awesomicCallbackUrl(publicAppUrl));
    return url !== null && (url.protocol === "https:" || url.protocol === "http:");
  } catch {
    return false;
  }
}

function endpoints(awesomicUrl: string) {
  return authorizationMetadata(new URL(awesomicUrl).origin);
}

async function call(target: AwesomicTarget, step: string, url: string, init: RequestInit, timeoutMs = CALL_TIMEOUT_MS) {
  const headers = new Headers(init.headers);
  headers.set(AWESOMIC_INSTANCE_HEADER, target.instanceId);
  let response: Response;
  try {
    response = await (target.fetchImpl ?? fetch)(url, { ...init, headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new AwesomicCallError("offline", step);
  }
  if (response.ok) return response;
  if (response.status >= 500) throw new AwesomicCallError("offline", step, response.status);
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
  const unauthorized = response.status === 401 || (response.status === 400 && body?.error === "invalid_grant");
  throw new AwesomicCallError(unauthorized ? "unauthorized" : "rejected", step, response.status);
}

async function readJson(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

type AwesomicPreflight = { ok: true } | { ok: false; reason: "own_url" | "unreachable" };

/** Pre-flight before Connect: this Studio's own URL, then Awesomic's OAuth metadata. */
export async function runAwesomicPreflight(target: AwesomicTarget, publicAppUrl: string): Promise<AwesomicPreflight> {
  if (!ownUrlCanReceiveConnect(publicAppUrl)) return { ok: false, reason: "own_url" };
  try {
    const url = `${new URL(target.awesomicUrl).origin}/.well-known/oauth-authorization-server`;
    const body = (await readJson(await call(target, "preflight", url, {}, PREFLIGHT_TIMEOUT_MS))) as {
      scopes_supported?: unknown;
      code_challenge_methods_supported?: unknown;
    } | null;
    const listed = (value: unknown, wanted: readonly string[]) =>
      Array.isArray(value) && wanted.every((entry) => value.includes(entry));
    if (
      listed(body?.scopes_supported, AWESOMIC_CONNECT_SCOPES) &&
      listed(body?.code_challenge_methods_supported, ["S256"])
    )
      return { ok: true };
  } catch {
    // Any failure to reach or read Awesomic means the same thing to the admin.
  }
  return { ok: false, reason: "unreachable" };
}

/** Registers this Studio as an OAuth client of Awesomic (RFC 7591, public client). */
export async function registerAwesomicOAuthClient(target: AwesomicTarget, publicAppUrl: string): Promise<string> {
  const response = await call(target, "client registration", endpoints(target.awesomicUrl).registration_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: `Awesomic Studio (${new URL(publicAppUrl).host})`,
      redirect_uris: [awesomicCallbackUrl(publicAppUrl)],
    }),
  });
  const body = (await readJson(response)) as { client_id?: unknown } | null;
  if (typeof body?.client_id !== "string" || !body.client_id)
    throw new AwesomicCallError("rejected", "client registration");
  return body.client_id;
}

export function buildAwesomicAuthorizeUrl(input: {
  awesomicUrl: string;
  clientId: string;
  publicAppUrl: string;
  state: string;
  codeChallenge: string;
}): string {
  const url = new URL(endpoints(input.awesomicUrl).authorization_endpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", awesomicCallbackUrl(input.publicAppUrl));
  url.searchParams.set("scope", AWESOMIC_CONNECT_SCOPES.join(" "));
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

export interface AwesomicTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresInSeconds: number;
}

async function tokenCall(target: AwesomicTarget, step: string, form: Record<string, string>): Promise<AwesomicTokens> {
  const response = await call(target, step, endpoints(target.awesomicUrl).token_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
  });
  const body = (await readJson(response)) as Record<string, unknown> | null;
  const granted = typeof body?.scope === "string" ? body.scope.split(" ") : [];
  if (
    typeof body?.access_token !== "string" ||
    typeof body.refresh_token !== "string" ||
    typeof body.expires_in !== "number" ||
    !AWESOMIC_CONNECT_SCOPES.every((scope) => granted.includes(scope))
  )
    throw new AwesomicCallError("rejected", step);
  return { accessToken: body.access_token, refreshToken: body.refresh_token, expiresInSeconds: body.expires_in };
}

export function exchangeAwesomicCode(
  target: AwesomicTarget,
  input: { clientId: string; code: string; codeVerifier: string; publicAppUrl: string },
): Promise<AwesomicTokens> {
  return tokenCall(target, "code exchange", {
    grant_type: "authorization_code",
    client_id: input.clientId,
    code: input.code,
    code_verifier: input.codeVerifier,
    redirect_uri: awesomicCallbackUrl(input.publicAppUrl),
  });
}

export function refreshAwesomicTokens(
  target: AwesomicTarget,
  input: { clientId: string; refreshToken: string },
): Promise<AwesomicTokens> {
  return tokenCall(target, "token refresh", {
    grant_type: "refresh_token",
    client_id: input.clientId,
    refresh_token: input.refreshToken,
  });
}

/** Revokes the grant behind the token on Awesomic (RFC 7009). */
export async function revokeAwesomicToken(target: AwesomicTarget, token: string): Promise<void> {
  await call(target, "revoke", endpoints(target.awesomicUrl).revocation_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token }),
  });
}

async function instanceCall<T>(
  target: AwesomicTarget,
  step: string,
  path: string,
  accessToken: string,
  body: unknown,
  parse: (raw: unknown) => T | null,
): Promise<T> {
  const response = await call(target, step, `${new URL(target.awesomicUrl).origin}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const parsed = parse(await readJson(response));
  if (!parsed) throw new AwesomicCallError("rejected", step);
  return parsed;
}

export function registerAwesomicInstance(
  target: AwesomicTarget,
  accessToken: string,
  body: AwesomicRegisterRequest,
): Promise<AwesomicRegisterResponse> {
  return instanceCall(target, "register", AWESOMIC_REGISTER_PATH, accessToken, body, parseAwesomicRegisterResponse);
}

export function sendAwesomicHeartbeat(
  target: AwesomicTarget,
  accessToken: string,
  body: AwesomicHeartbeatRequest,
): Promise<AwesomicHeartbeatResponse> {
  return instanceCall(target, "heartbeat", AWESOMIC_HEARTBEAT_PATH, accessToken, body, parseAwesomicHeartbeatResponse);
}
