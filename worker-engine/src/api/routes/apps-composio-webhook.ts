import { createHmac, timingSafeEqual } from "node:crypto";
import type Redis from "ioredis";
import type { AppConnectionsStore } from "@/apps/app-connections-store.ts";
import { NotFoundError, WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import { jsonResponse, readCappedBodyText } from "../utils.ts";

/**
 * Composio → us: a connected account became active again or expired. Signed
 * Standard-Webhooks style: `webhook-signature: v1,<base64 HMAC-SHA256>` over
 * `{webhook-id}.{webhook-timestamp}.{raw body}` with COMPOSIO_WEBHOOK_SECRET,
 * timestamp within 300 s, processed once per `webhook-id`. The body is read
 * only up to 64 KiB (a larger declared or streamed body is refused unread), and
 * the route is public, so the shared per-IP pre-auth mutation limit covers it.
 *
 * The webhook only moves an account we already bound to a person between
 * active and expired. It never binds a new account: only the browser callback
 * proves whose account it is.
 */

export const APPS_COMPOSIO_WEBHOOK_PATH = "/apps/composio/webhook";
const COMPOSIO_WEBHOOK_MAX_SKEW_SECONDS = 300;
const MAX_BODY_BYTES = 64 * 1024;
const SEEN_TTL_SECONDS = 24 * 60 * 60;
const WEBHOOK_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/** The events this route acts on, and the status each one means. Anything else is acknowledged and ignored. */
const STATUS_BY_EVENT: Record<string, "active" | "expired"> = {
  "composio.connected_account.activated": "active",
  "composio.connected_account.expired": "expired",
};

const log = createLogger("apps-composio-webhook");

function badRequest(error: string): Response {
  return jsonResponse({ error }, 400);
}

/**
 * The HMAC key for a webhook secret. A Standard Webhooks secret is
 * `whsec_<base64 key>` and signs with the decoded bytes; any other secret signs
 * with its own text, as Composio's raw secrets do.
 */
export function webhookSigningKey(secret: string): Buffer | string {
  return secret.startsWith("whsec_") ? Buffer.from(secret.slice("whsec_".length), "base64") : secret;
}

/** True when any `v1,<sig>` entry of the header is the HMAC of the signed content. */
export function signatureMatches(header: string, secret: string, signedContent: string): boolean {
  const expected = createHmac("sha256", webhookSigningKey(secret)).update(signedContent).digest();
  return header.split(" ").some((entry) => {
    const [version, signature] = entry.split(",", 2);
    if (version !== "v1" || !signature) return false;
    const supplied = Buffer.from(signature, "base64");
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  });
}

function accountIdOf(payload: unknown): { type: string; accountId: string | null } | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const { type, data } = payload as Record<string, unknown>;
  if (typeof type !== "string") return null;
  const id = typeof data === "object" && data !== null ? (data as Record<string, unknown>).id : undefined;
  return { type, accountId: typeof id === "string" && id.length > 0 && id.length <= 128 ? id : null };
}

export function createAppsComposioWebhookHandler(deps: {
  redis: Redis;
  store: AppConnectionsStore;
  /** Null when the feature or its webhook secret is not configured: 404. */
  secret: string | null;
  nowSeconds?: () => number;
}) {
  const now = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));

  return async function composioWebhook(req: Request): Promise<Response> {
    if (!deps.secret) throw new NotFoundError("route", APPS_COMPOSIO_WEBHOOK_PATH);
    const id = req.headers.get("webhook-id");
    const timestamp = req.headers.get("webhook-timestamp");
    const signature = req.headers.get("webhook-signature");
    if (!id || !WEBHOOK_ID.test(id) || !timestamp || !/^\d{1,12}$/.test(timestamp) || !signature) {
      return badRequest("bad_signature");
    }
    if (Math.abs(now() - Number(timestamp)) > COMPOSIO_WEBHOOK_MAX_SKEW_SECONDS) return badRequest("stale");
    let raw: string;
    try {
      raw = await readCappedBodyText(req, MAX_BODY_BYTES);
    } catch (err) {
      if (err instanceof WorkerError && err.code === "PAYLOAD_TOO_LARGE")
        return jsonResponse({ error: "too_large" }, 413);
      throw err;
    }
    if (!signatureMatches(signature, deps.secret, `${id}.${timestamp}.${raw}`)) return badRequest("bad_signature");

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return badRequest("bad_body");
    }
    const event = accountIdOf(parsed);
    if (!event) return badRequest("bad_body");

    const seenKey = `apps:composio:webhook:${id}`;
    if ((await deps.redis.set(seenKey, "1", "EX", SEEN_TTL_SECONDS, "NX")) !== "OK") {
      return jsonResponse({ ok: true, duplicate: true });
    }
    try {
      const status = STATUS_BY_EVENT[event.type];
      const updated = status && event.accountId ? await deps.store.applyAccountStatus(event.accountId, status) : false;
      if (status) log.info("composio account status webhook", { type: event.type, updated });
      return jsonResponse({ ok: true });
    } catch (err) {
      // Let Composio's retry of the same id be processed.
      await deps.redis.del(seenKey).catch(() => {});
      throw err;
    }
  };
}
