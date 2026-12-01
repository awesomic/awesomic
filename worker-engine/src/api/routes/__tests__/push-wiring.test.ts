import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { WebPushConfig } from "@/push/web-push-config.ts";
import { createPushRouteHandlers } from "../push-wiring.ts";

const ctx = {
  userId: "user-a",
  sessionToken: "session",
  email: "a@example.test",
  name: "A",
  userRole: "user",
  teamId: null,
  teamName: null,
  teamRole: null,
} satisfies AuthContext;

const webPushConfig: WebPushConfig = {
  enabled: false,
  publicKey: null,
  privateKey: null,
  maxPerUserPerHour: 10,
};

describe("push route wiring", () => {
  test("wraps each browser and native handler with auth and error handling", async () => {
    let authWrappers = 0;
    let errorWrappers = 0;
    const handlers = createPushRouteHandlers({
      pool: {} as never,
      redis: {} as never,
      webPushConfig,
      withAuth: (handler) => {
        authWrappers += 1;
        return (req) => handler(req, ctx);
      },
      withErrorHandler: (handler) => {
        errorWrappers += 1;
        return (req) => Promise.resolve(handler(req));
      },
    });

    expect(authWrappers).toBe(5);
    expect(errorWrappers).toBe(5);
    expect(
      await handlers.wrappedGetPushConfig(new Request("http://test/push-config")).then((response) => response.json()),
    ).toEqual({
      enabled: false,
      application_server_key: null,
    });
  });

  test("rejects startup when Web Push configuration was not admitted", () => {
    expect(() =>
      createPushRouteHandlers({
        pool: {} as never,
        redis: {} as never,
        webPushConfig: undefined,
        withAuth: (handler) => (req) => handler(req, ctx),
        withErrorHandler: (handler) => (req) => Promise.resolve(handler(req)),
      }),
    ).toThrow("Web Push configuration was not admitted at startup");
  });
});
