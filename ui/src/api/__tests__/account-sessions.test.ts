import { afterEach, describe, expect, test } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const { listAccountSessions, signOutAccountSession, signOutOtherAccountSessions } = await import("../account-sessions");

const realFetch = globalThis.fetch;
const calls: Array<{ url: string; init: RequestInit }> = [];

function respond(status: number, body: unknown) {
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = realFetch;
  calls.length = 0;
});

describe("account sessions API", () => {
  test("lists sessions in camelCase with epoch dates", async () => {
    respond(200, {
      sessions: [
        { id: "s1", device_label: "Chrome · macOS", created_at: "2026-10-23T10:00:00.000Z", current: true },
        { id: "s2", device_label: null, created_at: "2026-10-01T09:00:00.000Z", current: false },
      ],
    });
    expect(await listAccountSessions()).toEqual([
      { id: "s1", deviceLabel: "Chrome · macOS", createdAt: Date.parse("2026-10-23T10:00:00.000Z"), current: true },
      { id: "s2", deviceLabel: null, createdAt: Date.parse("2026-10-01T09:00:00.000Z"), current: false },
    ]);
    expect(calls[0]?.url).toEndWith("/auth/sessions");
  });

  test("signs one session out by id, and all others in one call", async () => {
    respond(200, { revoked: true });
    await signOutAccountSession("s 2");
    expect(calls[0]?.url).toEndWith("/auth/sessions/s%202");
    expect(calls[0]?.init.method).toBe("DELETE");
    respond(200, { revoked: 3 });
    expect(await signOutOtherAccountSessions()).toBe(3);
    expect(calls[1]?.url).toEndWith("/auth/sessions/sign-out-others");
    expect(calls[1]?.init.method).toBe("POST");
  });
});
