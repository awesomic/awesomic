import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { IMPERSONATION_REFUSAL } from "@/marketplace/human-task-request.ts";
import { ForbiddenError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import { type ConnectScope, intersectScopes } from "../principal.ts";
import { getPublicOrigin } from "../public-origin.ts";
import { hashConnectToken, mintConnectToken } from "../tokens.ts";
import {
  AuthorizeContextRejection,
  type AuthorizeContextRejectionReason,
  authorizeContextRejectionLog,
  rejectAs,
} from "./authorize-context-rejection.ts";
import {
  authorizationMetadata,
  boundedForm,
  boundedText,
  codeKey,
  issueTokenPair,
  metadata,
  OAuthRequestError,
  oauthCors,
  oauthJson,
  oauthOptions,
  parseRedirectUri,
  parseRequestedScopes,
  pkceS256,
  redirectMatches,
  redirectSetKey,
  replayKey,
  requireInstanceGrantOwner,
  tokenResponse,
} from "./contracts.ts";

export const canonicalResource = () => `${getPublicOrigin()}/mcp`;
const log = createLogger("connect-oauth");
const jsonBody = async (req: Request, max = 8192): Promise<Record<string, unknown>> => {
  const text = await boundedText(req, max);
  if (text.length > max) throw new OAuthRequestError("invalid_request", "request body too large", 413);
  const value = JSON.parse(text) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new OAuthRequestError("invalid_request", "body must be an object");
  return value as Record<string, unknown>;
};
const oauthError = (error: unknown): Response => {
  const e =
    error instanceof OAuthRequestError ? error : new OAuthRequestError("server_error", "OAuth request failed", 500);
  return oauthCors(oauthJson({ error: e.code, error_description: e.message }, e.status));
};
function rejectQueryToken(req: Request) {
  if (new URL(req.url).searchParams.has("access_token"))
    throw new OAuthRequestError("invalid_request", "access_token query parameters are not accepted");
}
async function client(pool: PgPool, id: string) {
  const r = await pool.query<{ client_id: string; client_name: string; redirect_uris: string[] }>(
    "SELECT client_id, client_name, redirect_uris FROM connect_oauth_clients WHERE client_id=$1",
    [id],
  );
  return r.rows[0] ?? null;
}
function matchClientRedirect(row: { redirect_uris: string[] }, redirect: string) {
  return row.redirect_uris.some((registered) => redirectMatches(registered, redirect));
}

export function createOAuthRoutes(input: { pool: PgPool; redis: Redis }) {
  const { pool, redis } = input;
  // Resolved per request so a server without PUBLIC_APP_URL still boots; only OAuth refuses.
  const publicOrigin = () => {
    try {
      return getPublicOrigin();
    } catch {
      throw new OAuthRequestError("temporarily_unavailable", "Studio's public address is not configured", 503);
    }
  };
  const resource = () => `${publicOrigin()}/mcp`;
  const ipOf = (req: Request) =>
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip") || "unknown";
  const limited = async (key: string, max: number) =>
    await redis.incr(key).then(async (n) => {
      await redis.expire(key, 60, "NX");
      return n > max;
    });
  const rejectLimit = (req: Request, key: string, max: number, includeIp = true) =>
    limited(`connect:oauth:rl:${key}:${includeIp ? ipOf(req) : "global"}`, max).then((hit) =>
      hit ? oauthCors(oauthJson({ error: "rate_limited" }, 429, { "Retry-After": "60" })) : null,
    );
  const publicResponse = (response: Response) => oauthCors(response);
  const discoveryResponse = (req: Request, body: () => unknown) => {
    try {
      rejectQueryToken(req);
      return publicResponse(oauthJson(body()));
    } catch (error) {
      return oauthError(error);
    }
  };
  return {
    options: () => oauthOptions(),
    prm: (req: Request) => discoveryResponse(req, () => metadata(publicOrigin())),
    prmMcp: (req: Request) => discoveryResponse(req, () => metadata(publicOrigin())),
    asMetadata: (req: Request) => discoveryResponse(req, () => authorizationMetadata(publicOrigin())),
    async register(req: Request) {
      try {
        const ipLimited = await rejectLimit(req, "register:ip", 120);
        if (ipLimited) return ipLimited;
        rejectQueryToken(req);
        const bodyText = await boundedText(req);
        let body: Record<string, unknown>;
        try {
          const parsed = JSON.parse(bodyText) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
          body = parsed as Record<string, unknown>;
        } catch {
          throw new OAuthRequestError("invalid_request", "body must be an object");
        }
        const uris = body.redirect_uris;
        if (
          !Array.isArray(uris) ||
          uris.length < 1 ||
          uris.length > 5 ||
          uris.some((u) => typeof u !== "string" || !parseRedirectUri(u))
        )
          throw new OAuthRequestError(
            "invalid_client_metadata",
            "redirect_uris must contain 1-5 valid HTTPS, loopback, or private-use URIs",
          );
        const limitedResponse = await rejectLimit(req, `register:set:${redirectSetKey(uris)}`, 10);
        if (limitedResponse) return limitedResponse;
        const name =
          [...String(body.client_name ?? "MCP client")]
            .filter((char) => {
              const code = char.codePointAt(0) ?? 0;
              return !(
                code < 0x20 ||
                code === 0x7f ||
                (code >= 0x202a && code <= 0x202e) ||
                (code >= 0x2066 && code <= 0x2069) ||
                code === 0x200e ||
                code === 0x200f ||
                code === 0x061c
              );
            })
            .join("")
            .trim()
            .slice(0, 80) || "MCP client";
        const id = `dcr_${randomUUID()}`;
        await pool.query(
          "INSERT INTO connect_oauth_clients (client_id, client_name, redirect_uris) VALUES ($1,$2,$3::jsonb)",
          [id, name, JSON.stringify(uris)],
        );
        return publicResponse(
          oauthJson({ client_id: id, client_name: name, redirect_uris: uris, token_endpoint_auth_method: "none" }, 201),
        );
      } catch (e) {
        return oauthError(e);
      }
    },
    async authorizeContext(req: Request, ctx: AuthContext) {
      try {
        const q = new URL(req.url).searchParams;
        const id = q.get("client_id") ?? "";
        const redirect = q.get("redirect_uri") ?? "";
        // Unknown client, redirect mismatch and response type share one public error; the reason is logged.
        const invalidClient = (reason: AuthorizeContextRejectionReason) =>
          new AuthorizeContextRejection(reason, "invalid_request", "invalid client or redirect_uri");
        const row = await client(pool, id);
        if (!row) throw invalidClient("client_not_found");
        if (!matchClientRedirect(row, redirect)) throw invalidClient("redirect_mismatch");
        if (q.get("response_type") !== "code") throw invalidClient("unsupported_response_type");
        const challenge = q.get("code_challenge") ?? "";
        const pkceRequired = (reason: AuthorizeContextRejectionReason) =>
          new AuthorizeContextRejection(reason, "invalid_request", "PKCE S256 is required");
        if (q.get("code_challenge_method") !== "S256") throw pkceRequired("pkce_method_unsupported");
        if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) throw pkceRequired("pkce_challenge_invalid");
        const requested = rejectAs("invalid_scope", () => parseRequestedScopes(q.get("scope") ?? "read"));
        requireInstanceGrantOwner(requested, ctx.teamRole);
        const resource = q.get("resource") || canonicalResource();
        if (resource !== canonicalResource())
          throw new AuthorizeContextRejection(
            "invalid_resource",
            "invalid_target",
            "resource must be the Studio MCP resource",
          );
        const nonce = randomUUID();
        await redis.set(
          `connect:oauth:consent:${nonce}`,
          JSON.stringify({
            userId: ctx.userId,
            clientId: id,
            redirectUri: redirect,
            state: q.get("state") ?? "",
            challenge,
            scopes: requested,
            resource,
          }),
          "EX",
          600,
        );
        return oauthJson({
          client_id: id,
          client_name: row.client_name,
          redirect_uri: redirect,
          state: q.get("state"),
          scopes: requested,
          resource,
          nonce,
        });
      } catch (e) {
        // The single rejection point: one sanitized event per refused request.
        const response = oauthError(e);
        const event = authorizeContextRejectionLog({
          error: e,
          status: response.status,
          requestId: req.headers.get("x-request-id"),
          userId: ctx.userId,
        });
        if (response.status >= 500) log.error("OAuth authorize-context request failed", event);
        else log.warn("OAuth authorize-context request rejected", event);
        return response;
      }
    },
    async consent(req: Request, ctx: AuthContext) {
      if (ctx.impersonatedByUserId) throw new ForbiddenError(IMPERSONATION_REFUSAL);
      try {
        if (req.headers.get("Origin") !== publicOrigin())
          throw new OAuthRequestError("invalid_request", "invalid origin", 403);
        const body = await jsonBody(req);
        const nonce = String(body.nonce ?? "");
        const raw = await redis.getdel(`connect:oauth:consent:${nonce}`);
        if (!raw) throw new OAuthRequestError("invalid_request", "consent expired", 403);
        const pending = JSON.parse(raw) as {
          userId: string;
          clientId: string;
          redirectUri: string;
          state: string;
          challenge: string;
          scopes: ConnectScope[];
          resource: string;
        };
        if (pending.userId !== ctx.userId)
          throw new OAuthRequestError("invalid_request", "consent session mismatch", 403);
        const granted =
          body.approved === false
            ? []
            : intersectScopes(parseRequestedScopes(body.scopes ?? pending.scopes), pending.scopes);
        requireInstanceGrantOwner(granted, ctx.teamRole);
        const target = new URL(pending.redirectUri);
        target.searchParams.set("state", pending.state);
        target.searchParams.set("iss", publicOrigin());
        if (!granted.length) {
          target.searchParams.set("error", "access_denied");
          return oauthJson({ redirect_to: target.toString() });
        }
        const grant = await pool.query<{ id: string }>(
          // The grant is labelled with the registered client name ("Claude Code"), never the opaque client id.
          `INSERT INTO connect_grants (user_id, kind, client_id, label, scopes, resource)
           SELECT $1, 'oauth', client.client_id, client.client_name, $3, $4
             FROM connect_oauth_clients client WHERE client.client_id = $2
           RETURNING id`,
          [ctx.userId, pending.clientId, granted, pending.resource],
        );
        const grantId = grant.rows[0]?.id;
        if (!grantId) throw new OAuthRequestError("invalid_request", "invalid client or redirect_uri");
        const code = mintConnectToken("code");
        await redis.set(
          codeKey(code),
          JSON.stringify({
            grantId,
            clientId: pending.clientId,
            redirectUri: pending.redirectUri,
            challenge: pending.challenge,
            resource: pending.resource,
            scopes: granted,
          }),
          "EX",
          60,
        );
        target.searchParams.set("code", code);
        return oauthJson({ redirect_to: target.toString() });
      } catch (e) {
        return oauthError(e);
      }
    },
    async token(req: Request) {
      const startedAt = Date.now();
      try {
        const ipLimited = await rejectLimit(req, "token:ip", 600);
        if (ipLimited) return ipLimited;
        rejectQueryToken(req);
        const form = await boundedForm(req);
        const credential = hashConnectToken(form.get("refresh_token") || form.get("code") || "unknown");
        const limitedResponse = await rejectLimit(req, `token:credential:${credential}`, 120);
        if (limitedResponse) return limitedResponse;
        const grantType = form.get("grant_type");
        if (grantType === "authorization_code") return publicResponse(await exchangeCode(form));
        if (grantType === "refresh_token") return publicResponse(await rotateRefresh(form));
        throw new OAuthRequestError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
      } catch (e) {
        const error =
          e instanceof OAuthRequestError ? e : new OAuthRequestError("server_error", "OAuth request failed", 500);
        log.warn("Connect token request failed", {
          event: "connect.token_error",
          error_code: error.code,
          status: error.status,
          ms: Date.now() - startedAt,
        });
        return oauthError(e);
      }
    },
    async revoke(req: Request) {
      try {
        const limitedResponse = await rejectLimit(req, "revoke:ip", 120);
        if (limitedResponse) return limitedResponse;
        rejectQueryToken(req);
        const form = await boundedForm(req);
        const token = form.get("token") ?? "";
        if (token)
          await pool.query(
            `UPDATE connect_grants SET revoked_at=COALESCE(revoked_at,now()) WHERE id IN (SELECT grant_id FROM connect_tokens WHERE token_hash=$1)`,
            [hashConnectToken(token)],
          );
        return publicResponse(oauthJson({}));
      } catch (e) {
        return oauthError(e);
      }
    },
  };

  async function exchangeCode(form: URLSearchParams): Promise<Response> {
    const code = form.get("code") ?? "";
    const redirect = form.get("redirect_uri") ?? "";
    const id = form.get("client_id") ?? "";
    const verifier = form.get("code_verifier") ?? "";
    if (form.get("resource") !== null && form.get("resource") !== resource())
      throw new OAuthRequestError("invalid_target", "resource must be the Studio MCP resource");
    const raw = await redis.getdel(codeKey(code));
    if (!raw) {
      const replayGrant = await redis.get(replayKey(code));
      if (replayGrant) {
        await pool.query("UPDATE connect_grants SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1", [replayGrant]);
        log.warn("Connect authorization code replay revoked its grant", {
          event: "connect.code_replay",
          grant_id: replayGrant,
          kind: "authorization_code",
          reason: "replay",
          status: 400,
        });
      }
      throw new OAuthRequestError("invalid_grant", "authorization code is invalid or expired");
    }
    const pending = JSON.parse(raw) as {
      grantId: string;
      clientId: string;
      redirectUri: string;
      challenge: string;
      resource: string;
      scopes: ConnectScope[];
    };
    if (pending.clientId !== id || pending.redirectUri !== redirect || !pkceS256(verifier, pending.challenge))
      throw new OAuthRequestError("invalid_grant", "authorization code is invalid");
    await redis.set(replayKey(code), pending.grantId, "EX", 30 * 86400);
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const pair = await issueTokenPair(db, pending.grantId);
      await db.query("COMMIT");
      return tokenResponse(pair, pending.scopes.join(" "));
    } catch (e) {
      await db.query("ROLLBACK");
      await redis.del(replayKey(code));
      throw e;
    } finally {
      db.release();
    }
  }
  async function rotateRefresh(form: URLSearchParams): Promise<Response> {
    const token = form.get("refresh_token") ?? "";
    if (form.get("resource") !== null && form.get("resource") !== resource())
      throw new OAuthRequestError("invalid_target", "resource must be the Studio MCP resource");
    const db = await pool.connect();
    let committed = false;
    try {
      await db.query("BEGIN");
      await db.query(
        `DELETE FROM connect_tokens WHERE id IN (
           SELECT id FROM connect_tokens
           WHERE expires_at < now()-interval '1 day' OR consumed_at < now()-interval '1 day'
           ORDER BY created_at LIMIT 100
         )`,
      );
      const found = await db.query<{
        id: string;
        grant_id: string;
        consumed_at: string | null;
        successor_id: string | null;
        client_id: string;
        scopes: ConnectScope[];
      }>(
        `SELECT t.id, t.grant_id, t.consumed_at, t.successor_id, g.scopes, g.client_id
         FROM connect_tokens t JOIN connect_grants g ON g.id=t.grant_id
         WHERE t.token_hash=$1 AND t.kind='refresh' AND t.expires_at>now()
           AND g.revoked_at IS NULL AND g.resource=$2
         FOR UPDATE OF t`,
        [hashConnectToken(token), resource()],
      );
      const row = found.rows[0];
      if (!row) throw new OAuthRequestError("invalid_grant", "refresh token is invalid");
      if (form.get("client_id") !== row.client_id)
        throw new OAuthRequestError("invalid_grant", "refresh token is invalid");
      if (row.consumed_at) {
        const successor = row.successor_id
          ? (
              await db.query<{ consumed_at: string | null }>(
                "SELECT consumed_at FROM connect_tokens WHERE id=$1 FOR UPDATE",
                [row.successor_id],
              )
            ).rows[0]
          : null;
        if (!successor || successor.consumed_at || Date.now() - Date.parse(row.consumed_at) > 60_000) {
          await db.query("UPDATE connect_grants SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1", [row.grant_id]);
          await db.query("COMMIT");
          committed = true;
          log.warn("Connect refresh-token reuse revoked its grant", {
            event: "connect.refresh_reuse_revoked",
            grant_id: row.grant_id,
            kind: "refresh",
            reason: successor?.consumed_at ? "successor_used" : "grace_expired",
            status: 400,
          });
          throw new OAuthRequestError("invalid_grant", "refresh token reuse revoked the grant");
        }
        const pair = await issueTokenPair(db, row.grant_id);
        await db.query("UPDATE connect_tokens SET consumed_at=now(), successor_id=$2 WHERE id=$1", [
          row.successor_id,
          pair.refreshId,
        ]);
        await db.query("COMMIT");
        committed = true;
        return tokenResponse(pair, row.scopes.join(" "));
      }
      const pair = await issueTokenPair(db, row.grant_id);
      await db.query("UPDATE connect_tokens SET consumed_at=now(), successor_id=$2 WHERE id=$1", [
        row.id,
        pair.refreshId,
      ]);
      await db.query("COMMIT");
      committed = true;
      return tokenResponse(pair, row.scopes.join(" "));
    } catch (e) {
      if (!committed) await db.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      db.release();
    }
  }
}
