import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { accountDeletionReceiptCookiePath } from "@/account-deletion/service.ts";
import { ALLOWED_ORIGINS, initCors } from "@/api/middleware/cors.ts";
import { buildServerRouteEntries } from "../../server-route-entries.ts";
import { withAccountDeletionPreAuthGuard } from "../account-deletion.ts";

function deletionRequest(path: string, origin = "https://studio.example.com"): Request {
  return new Request(`https://studio.example.com${path}`, {
    method: "POST",
    headers: { Origin: origin },
  });
}

// The origin check reads the process-wide CORS allowlist, which other files in
// the same bun process replace through `initCors`. Each case owns the allowlist
// it relies on and hands the previous one back.
const STUDIO_DEV_ORIGIN = "http://localhost:5173";

describe("account deletion pre-auth guard", () => {
  let previousOrigins: string[];
  beforeEach(() => {
    previousOrigins = [...ALLOWED_ORIGINS];
    initCors([STUDIO_DEV_ORIGIN]);
  });
  afterEach(() => initCors(previousOrigins));

  test("derives the receipt cookie path from either mounted account-deletion URL", () => {
    expect(
      accountDeletionReceiptCookiePath(new Request("https://studio.example.com/auth/account-deletion/preview")),
    ).toBe("/auth/account-deletion");
    expect(
      accountDeletionReceiptCookiePath(new Request("https://studio.example.com/api/auth/account-deletion/status")),
    ).toBe("/api/auth/account-deletion");
  });

  test("mounts preview, confirmation, and signed-out status with the intended access boundary", () => {
    const preview = () => new Response(null, { status: 204 });
    const confirm = () => new Response(null, { status: 202 });
    const status = () => new Response(null, { status: 200 });
    const routes = buildServerRouteEntries({
      wrappedAccountDeletionPreview: preview,
      wrappedAccountDeletionConfirm: confirm,
      wrappedAccountDeletionStatus: status,
    }).filter((entry) => entry && entry.id.startsWith("auth.account-deletion."));

    expect(routes).toEqual([
      expect.objectContaining({
        id: "auth.account-deletion.preview",
        method: "POST",
        path: "/auth/account-deletion/preview",
        access: "auth",
        handler: preview,
      }),
      expect.objectContaining({
        id: "auth.account-deletion.confirm",
        method: "POST",
        path: "/auth/account-deletion/confirm",
        access: "auth",
        handler: confirm,
      }),
      expect.objectContaining({
        id: "auth.account-deletion.status",
        method: "POST",
        path: "/auth/account-deletion/status",
        access: "public",
        handler: status,
      }),
    ]);
  });

  test("rejects URL credentials before the authenticated handler runs", async () => {
    let handlerCalls = 0;
    const handler = withAccountDeletionPreAuthGuard(async () => {
      handlerCalls += 1;
      const response = new Response(null, { status: 204 });
      response.headers.set("Set-Cookie", "session=unexpected");
      return response;
    });

    const response = await handler(deletionRequest("/auth/account-deletion/preview?access_token=valid-session"));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "url_credentials_not_allowed" });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(handlerCalls).toBe(0);
  });

  test("rejects a hostile origin before the authenticated handler runs", async () => {
    let handlerCalls = 0;
    const handler = withAccountDeletionPreAuthGuard(async () => {
      handlerCalls += 1;
      return new Response(null, { status: 204 });
    });

    const response = await handler(deletionRequest("/auth/account-deletion/confirm", "https://attacker.example"));

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: "origin_not_allowed" });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(handlerCalls).toBe(0);
  });

  test("delegates a same-origin cookie or bearer request", async () => {
    let handlerCalls = 0;
    const handler = withAccountDeletionPreAuthGuard(async () => {
      handlerCalls += 1;
      return new Response(null, { status: 204 });
    });

    const response = await handler(deletionRequest("/auth/account-deletion/preview"));

    expect(response.status).toBe(204);
    expect(handlerCalls).toBe(1);
  });

  test("delegates a configured Studio origin through a local reverse proxy", async () => {
    let handlerCalls = 0;
    const handler = withAccountDeletionPreAuthGuard(async () => {
      handlerCalls += 1;
      return new Response(null, { status: 204 });
    });
    const request = new Request("http://127.0.0.1:3103/auth/account-deletion/preview", {
      method: "POST",
      headers: { Origin: STUDIO_DEV_ORIGIN },
    });

    const response = await handler(request);

    expect(response.status).toBe(204);
    expect(handlerCalls).toBe(1);
  });
});
