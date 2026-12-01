import type { PoolClient } from "pg";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { RateLimiter } from "@/api/middleware/rate-limit.ts";
import { readSensitiveJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { validatePushEndpointUrl } from "@/security/egress-policy.ts";
import { DatabaseError, UnauthorizedError, ValidationError, WorkerError } from "@/shared/index.ts";

const PUSH_SUBSCRIPTION_MAX_BYTES = 2048;
export const PUSH_SUBSCRIPTION_ENDPOINT_MAX_LENGTH = 1536;
const P256DH_MAX_LENGTH = 256;
const AUTH_MAX_LENGTH = 128;
const USER_AGENT_MAX_LENGTH = 256;
const MAX_SUBSCRIPTIONS_PER_USER = 20;
// POST can rebind an endpoint across owners and then prune the new owner's
// rows. Serialize that two-owner lock topology before taking any row lock so
// crossed endpoint swaps cannot deadlock unique-index and prune locks.
const PUSH_SUBSCRIPTIONS_WRITE_LOCK_KEY = "push-subscriptions:write-v1";
const POST_FIELDS = new Set(["endpoint", "keys", "user_agent", "hide_preview"]);
const KEY_FIELDS = new Set(["p256dh", "auth"]);
const DELETE_FIELDS = new Set(["endpoint"]);

export const PUSH_SUBSCRIPTION_USER_MAX_REQUESTS_PER_MINUTE = 30;

interface PushSubscriptionInput {
  endpoint: string;
  p256dh: string;
  auth: string;
  userAgent: string | null;
  hidePreview: boolean;
}

function boundedNonEmptyString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength || value.trim().length === 0) {
    throw new ValidationError(`${field} must be a bounded non-empty string`);
  }
  return value;
}

function strictObject(raw: unknown, fields: ReadonlySet<string>): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("request body must be an object");
  }
  const record = raw as Record<string, unknown>;
  if (Object.keys(record).some((key) => !fields.has(key))) {
    throw new ValidationError("request body contains unsupported fields");
  }
  return record;
}

function canonicalBase64UrlBytes(value: unknown, field: string, expectedBytes: number): Buffer {
  const raw = boundedNonEmptyString(value, field, field === "keys.p256dh" ? P256DH_MAX_LENGTH : AUTH_MAX_LENGTH);
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw new ValidationError(`${field} must be canonical base64url`);
  const decoded = Buffer.from(raw, "base64url");
  if (decoded.byteLength !== expectedBytes || decoded.toString("base64url") !== raw) {
    throw new ValidationError(`${field} has an invalid decoded length`);
  }
  return decoded;
}

export function parsePushSubscriptionPostInput(raw: unknown): PushSubscriptionInput {
  const record = strictObject(raw, POST_FIELDS);
  const endpoint = boundedNonEmptyString(record.endpoint, "endpoint", PUSH_SUBSCRIPTION_ENDPOINT_MAX_LENGTH);
  if (!validatePushEndpointUrl(endpoint).ok) throw new ValidationError("endpoint is not an allowed push service URL");
  const keys = strictObject(record.keys, KEY_FIELDS);
  if (Object.keys(keys).length !== KEY_FIELDS.size) throw new ValidationError("keys must contain p256dh and auth");
  const userAgent =
    record.user_agent === undefined
      ? null
      : boundedNonEmptyString(record.user_agent, "user_agent", USER_AGENT_MAX_LENGTH);
  if (record.hide_preview !== undefined && typeof record.hide_preview !== "boolean") {
    throw new ValidationError("hide_preview must be a boolean");
  }
  const p256dh = canonicalBase64UrlBytes(keys.p256dh, "keys.p256dh", 65);
  if (p256dh[0] !== 0x04) throw new ValidationError("keys.p256dh must be an uncompressed P-256 public key");
  canonicalBase64UrlBytes(keys.auth, "keys.auth", 16);
  return {
    endpoint,
    p256dh: keys.p256dh as string,
    auth: keys.auth as string,
    userAgent,
    hidePreview: record.hide_preview ?? false,
  };
}

export function parsePushSubscriptionDeleteInput(raw: unknown): { endpoint: string } {
  const record = strictObject(raw, DELETE_FIELDS);
  // Deletion never performs egress. Do not strand a stored capability merely
  // because the service allowlist changed after it was persisted.
  return {
    endpoint: boundedNonEmptyString(record.endpoint, "endpoint", PUSH_SUBSCRIPTION_ENDPOINT_MAX_LENGTH),
  };
}

export function createPushSubscriptionRoutes(pool: PgPool, userRateLimiter: RateLimiter) {
  async function create(req: Request, ctx: AuthContext): Promise<Response> {
    const limited = await userRateLimiter.check(ctx.userId);
    if (limited) return limited;
    const input = parsePushSubscriptionPostInput(
      await readSensitiveJsonBody<unknown>(req, { maxBytes: PUSH_SUBSCRIPTION_MAX_BYTES }),
    );

    let client: PoolClient | null = null;
    try {
      client = await pool.connect();
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [PUSH_SUBSCRIPTIONS_WRITE_LOCK_KEY]);
      const user = await client.query<{ id: string }>("SELECT id FROM users WHERE id = $1 FOR UPDATE", [ctx.userId]);
      if (!user.rows[0]) throw new UnauthorizedError("Invalid or expired session");
      const session = await client.query<{ id: string }>(
        `SELECT s.id
           FROM sessions s
          WHERE s.user_id = $1 AND s.token = $2 AND s.expires_at > now()
          FOR KEY SHARE`,
        [ctx.userId, ctx.sessionToken],
      );
      const sessionId = session.rows[0]?.id;
      if (!sessionId) throw new UnauthorizedError("Invalid or expired session");

      await client.query(
        `INSERT INTO push_subscriptions (
           user_id, session_id, endpoint, p256dh, auth, user_agent, hide_preview,
           failure_count, last_success_at, last_failure_at, last_error, last_used_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, NULL, NULL, NULL, now())
         ON CONFLICT (endpoint) DO UPDATE
         SET user_id = EXCLUDED.user_id,
             session_id = EXCLUDED.session_id,
             p256dh = EXCLUDED.p256dh,
             auth = EXCLUDED.auth,
             user_agent = EXCLUDED.user_agent,
             hide_preview = EXCLUDED.hide_preview,
             failure_count = 0,
             last_success_at = NULL,
             last_failure_at = NULL,
             last_error = NULL,
             last_used_at = now()`,
        [ctx.userId, sessionId, input.endpoint, input.p256dh, input.auth, input.userAgent, input.hidePreview],
      );
      await client.query(
        `DELETE FROM push_subscriptions
          WHERE id IN (
            SELECT id
              FROM push_subscriptions
             WHERE user_id = $1
             ORDER BY last_used_at DESC, created_at DESC, id DESC
             OFFSET $2
          )`,
        [ctx.userId, MAX_SUBSCRIPTIONS_PER_USER],
      );
      await client.query("COMMIT");
      return new Response(null, { status: 204 });
    } catch (error) {
      if (client !== null) {
        try {
          await client.query("ROLLBACK");
        } catch {
          throw new DatabaseError("Push subscription operation failed");
        }
      }
      if (error instanceof WorkerError) throw error;
      throw new DatabaseError("Push subscription operation failed");
    } finally {
      client?.release();
    }
  }

  async function remove(req: Request, ctx: AuthContext): Promise<Response> {
    const { endpoint } = parsePushSubscriptionDeleteInput(
      await readSensitiveJsonBody<unknown>(req, { maxBytes: PUSH_SUBSCRIPTION_MAX_BYTES }),
    );
    try {
      await pool.query("DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2", [endpoint, ctx.userId]);
    } catch {
      throw new DatabaseError("Push subscription operation failed");
    }
    return new Response(null, { status: 204 });
  }

  return { create, remove };
}
