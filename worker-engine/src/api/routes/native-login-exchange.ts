import { createHash } from "node:crypto";
import type Redis from "ioredis";
import { jsonResponse, readSensitiveJsonBody } from "@/api/utils.ts";
import { type DirectLoginProvider, isDirectLoginProvider } from "@/auth/oauth/direct-login-providers.ts";
import { isPkceVerifier } from "@/auth/oauth/oauth-core.ts";
import { pkceS256 } from "@/connect/oauth/contracts.ts";
import { ValidationError } from "@/shared/errors.ts";

export const NATIVE_LOGIN_EXCHANGE_PATH = "/auth/native/exchange";

interface NativeLoginCodeRecord {
  userId: string;
  provider: DirectLoginProvider;
  challenge: string;
  accountCreated: boolean;
}

/** Redis key shared by the callback producer and exchange consumer; raw codes never enter keys. */
export function nativeLoginCodeKey(code: string): string {
  return `native-login:code:${createHash("sha256").update(code).digest("base64url")}`;
}

function parseRecord(raw: string): NativeLoginCodeRecord | null {
  try {
    const value = JSON.parse(raw) as Partial<NativeLoginCodeRecord>;
    return typeof value.userId === "string" &&
      typeof value.provider === "string" &&
      isDirectLoginProvider(value.provider) &&
      typeof value.challenge === "string" &&
      typeof value.accountCreated === "boolean"
      ? (value as NativeLoginCodeRecord)
      : null;
  } catch {
    return null;
  }
}

export function createNativeLoginExchangeHandler(deps: {
  redis?: Redis;
  issueSession: (
    req: Request,
    userId: string,
    provider: DirectLoginProvider,
    accountCreated: boolean,
  ) => Promise<Response>;
}) {
  return async function handleNativeLoginExchange(req: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await readSensitiveJsonBody<unknown>(req, { maxBytes: 1024 });
    } catch (error) {
      if (error instanceof ValidationError) return jsonResponse({ error: "invalid_request" }, 400);
      throw error;
    }
    if (!body || typeof body !== "object" || Array.isArray(body))
      return jsonResponse({ error: "invalid_request" }, 400);
    const { code, code_verifier: codeVerifier } = body as { code?: unknown; code_verifier?: unknown };
    if (typeof code !== "string" || !code || typeof codeVerifier !== "string" || !isPkceVerifier(codeVerifier)) {
      return jsonResponse({ error: "invalid_request" }, 400);
    }
    if (!deps.redis) return jsonResponse({ error: "invalid_code" }, 401);
    const raw = await deps.redis.getdel(nativeLoginCodeKey(code));
    const record = raw ? parseRecord(raw) : null;
    if (!record || !pkceS256(codeVerifier, record.challenge)) {
      return jsonResponse({ error: "invalid_code" }, 401);
    }
    return deps.issueSession(req, record.userId, record.provider, record.accountCreated);
  };
}
