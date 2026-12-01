import { afterAll, describe, expect, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import { getTestPool, getTestRedis, isDbReachable, isRedisReachable } from "@/__tests__/setup.ts";
import { upsertAppCatalogRows } from "@/apps/app-auth-config.ts";
import { createAppConnectionsStore } from "@/apps/app-connections-store.ts";
import { createAppsComposioWebhookHandler, signatureMatches } from "../apps-composio-webhook.ts";
import { createUser, WEBHOOK_SECRET } from "./apps-connect-harness.ts";

const READY = (await isDbReachable()) && (await isRedisReachable());
const NOW = 1_800_000_000;

function signed(body: unknown, { id = `msg_${randomUUID()}`, timestamp = NOW, secret = WEBHOOK_SECRET } = {}): Request {
  const raw = JSON.stringify(body);
  const signature = createHmac("sha256", secret).update(`${id}.${timestamp}.${raw}`).digest("base64");
  return new Request("http://localhost:5173/apps/composio/webhook", {
    method: "POST",
    headers: {
      "webhook-id": id,
      "webhook-timestamp": String(timestamp),
      "webhook-signature": `v1,${signature}`,
      "Content-Type": "application/json",
    },
    body: raw,
  });
}

describe.skipIf(!READY)("Composio webhook", async () => {
  // Bun still runs a skipped describe's body to collect its tests; connect only when the services are up.
  if (!READY) return;
  const pool = await getTestPool();
  const redis = getTestRedis();
  const store = createAppConnectionsStore(pool);
  const handler = createAppsComposioWebhookHandler({ redis, store, secret: WEBHOOK_SECRET, nowSeconds: () => NOW });
  const person = await createUser(pool, "hook");
  afterAll(async () => {
    await pool.query("DELETE FROM users WHERE id = $1", [person.id]);
  });

  async function connection(status: string, accountId: string | null) {
    await upsertAppCatalogRows(pool, [
      { toolkit: "gmail", name: "Gmail", logoUrl: "https://logos.composio.dev/api/gmail", connectKind: "oauth" },
    ]);
    await pool.query("DELETE FROM user_app_connections WHERE user_id = $1", [person.id]);
    await pool.query(
      `INSERT INTO user_app_connections (user_id, toolkit, status, external_account_id, queue_id, expires_at)
       VALUES ($1, 'gmail', $2, $3, $4, $5)`,
      status === "pending"
        ? [person.id, status, null, randomUUID(), new Date(Date.now() + 60_000)]
        : [person.id, status, accountId, null, null],
    );
  }
  const statusOf = async () =>
    (await pool.query<{ status: string }>("SELECT status FROM user_app_connections WHERE user_id = $1", [person.id]))
      .rows[0]?.status;

  test("an expired account shows as needing reconnect, and activation brings it back", async () => {
    const accountId = `ca_${randomUUID()}`;
    await connection("active", accountId);
    const expired = await handler(signed({ type: "composio.connected_account.expired", data: { id: accountId } }));
    expect(expired.status).toBe(200);
    expect(await statusOf()).toBe("expired");
    await handler(signed({ type: "composio.connected_account.activated", data: { id: accountId } }));
    expect(await statusOf()).toBe("active");
  });

  test("the same delivery id is processed once", async () => {
    const accountId = `ca_${randomUUID()}`;
    await connection("active", accountId);
    const id = `msg_${randomUUID()}`;
    await handler(signed({ type: "composio.connected_account.expired", data: { id: accountId } }, { id }));
    await pool.query("UPDATE user_app_connections SET status = 'active' WHERE user_id = $1", [person.id]);
    const replay = await handler(
      signed({ type: "composio.connected_account.expired", data: { id: accountId } }, { id }),
    );
    expect(await replay.json()).toEqual({ ok: true, duplicate: true });
    expect(await statusOf()).toBe("active");
  });

  test("bad signatures, wrong secrets and stale or future timestamps are refused with 400", async () => {
    const accountId = `ca_${randomUUID()}`;
    await connection("active", accountId);
    const body = { type: "composio.connected_account.expired", data: { id: accountId } };
    const cases = [
      signed(body, { secret: "not-the-secret" }),
      signed(body, { timestamp: NOW - 301 }),
      signed(body, { timestamp: NOW + 301 }),
    ];
    const tampered = signed(body);
    const forged = new Request(tampered.url, {
      method: "POST",
      headers: tampered.headers,
      body: JSON.stringify({ ...body, data: { id: "ca_other" } }),
    });
    const unsigned = new Request(tampered.url, { method: "POST", body: JSON.stringify(body) });
    for (const request of [...cases, forged, unsigned]) {
      expect((await handler(request)).status).toBe(400);
    }
    expect(await statusOf()).toBe("active");
    // Inside the window is accepted.
    expect((await handler(signed(body, { timestamp: NOW - 299 }))).status).toBe(200);
  });

  test("a webhook never binds an account that the browser callback has not bound", async () => {
    await connection("pending", null);
    const response = await handler(
      signed({ type: "composio.connected_account.activated", data: { id: `ca_${randomUUID()}` } }),
    );
    expect(response.status).toBe(200);
    expect(await statusOf()).toBe("pending");
  });

  test("other event types are acknowledged and ignored", async () => {
    const accountId = `ca_${randomUUID()}`;
    await connection("active", accountId);
    const response = await handler(signed({ type: "composio.trigger.message", data: { id: accountId } }));
    expect(response.status).toBe(200);
    expect(await statusOf()).toBe("active");
  });
});

describe("webhook signing key", () => {
  test("a Standard Webhooks whsec_ secret signs with its decoded bytes; a raw secret with its text", () => {
    const key = Buffer.from("composio-webhook-key-bytes");
    const content = "msg_1.1700000000.{}";
    const byBytes = createHmac("sha256", key).update(content).digest("base64");
    expect(signatureMatches(`v1,${byBytes}`, `whsec_${key.toString("base64")}`, content)).toBe(true);
    const byText = createHmac("sha256", "raw-secret").update(content).digest("base64");
    expect(signatureMatches(`v1,${byText}`, "raw-secret", content)).toBe(true);
    expect(signatureMatches(`v1,${byText}`, `whsec_${key.toString("base64")}`, content)).toBe(false);
  });
});

describe("webhook body cap", () => {
  // Never reached: an oversized body is refused before any Redis or database work.
  const handler = createAppsComposioWebhookHandler({
    redis: {} as never,
    store: {} as never,
    secret: WEBHOOK_SECRET,
    nowSeconds: () => NOW,
  });

  /** A 4 MiB body served in 16 KiB chunks, counting how much of it the handler pulled. */
  function hugeBody(): { stream: ReadableStream<Uint8Array>; pulled: () => number } {
    let sent = 0;
    const chunk = new Uint8Array(16 * 1024).fill(0x61);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 4 * 1024 * 1024) return controller.close();
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    return { stream, pulled: () => sent };
  }

  function hookRequest(body: ReadableStream<Uint8Array>, headers: Record<string, string> = {}): Request {
    return new Request("http://localhost:5173/apps/composio/webhook", {
      method: "POST",
      headers: {
        "webhook-id": "msg_big",
        "webhook-timestamp": String(NOW),
        "webhook-signature": "v1,AAAA",
        ...headers,
      },
      body,
    });
  }

  test("a body declared over 64 KiB is refused with 413 without reading it", async () => {
    const { stream, pulled } = hugeBody();
    const response = await handler(hookRequest(stream, { "content-length": String(4 * 1024 * 1024) }));
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "too_large" });
    // Only what the stream buffers ahead on its own, never the body.
    expect(pulled()).toBeLessThanOrEqual(32 * 1024);
  });

  test("an undeclared streamed body is cut off as soon as it crosses 64 KiB", async () => {
    const { stream, pulled } = hugeBody();
    const response = await handler(hookRequest(stream));
    expect(response.status).toBe(413);
    expect(pulled()).toBeLessThanOrEqual(128 * 1024);
  });
});
