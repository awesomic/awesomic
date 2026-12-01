/**
 * The transport-level 401 contract: an expired session outside `/auth` reaches
 * one registered handler, and the auth surface is left alone so a wrong password
 * cannot become a redirect loop.
 *
 * Runs isolated for the same reason client.test.ts does — it replaces global
 * fetch and storage, which leaks across a suite that runs in one process.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const { request, setUnauthorizedHandler } = await import("../client");
const { apiNetworkBackoff } = await import("../../lib/api-network-backoff");

interface Seen {
  paths: string[];
}

function mockFetchStatus(status: number): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ message: "Authentication required" }), {
      status,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

describe("the 401 handler", () => {
  let restoreFetch: () => void = () => {};
  let seen: Seen;

  beforeEach(() => {
    seen = { paths: [] };
    setUnauthorizedHandler(async (path) => {
      seen.paths.push(path);
      return true;
    });
    restoreFetch = mockFetchStatus(401);
  });

  afterEach(() => {
    restoreFetch();
    setUnauthorizedHandler(null);
  });

  it("reports the path of a failed action so the session can be retired once", async () => {
    await expect(request("/agent/message", { method: "POST", body: {} })).rejects.toThrow();
    expect(seen.paths).toEqual(["/agent/message"]);
  });

  it("still rejects the call — handling the 401 must not swallow the failure", async () => {
    // The action that failed has to learn it failed; it just stops narrating the
    // server's authentication wording to the user.
    let status: number | null = null;
    await request("/projects").catch((error: { status?: number }) => {
      status = error?.status ?? null;
    });
    expect(status).toBe(401);
  });

  it("leaves the auth surface to its callers, so a wrong password stays inline", async () => {
    for (const path of [
      "/auth/login",
      "/auth/register",
      "/auth/password-reset/request",
      "/auth/me",
      "/invites/abc/register",
    ]) {
      await expect(request(path, { method: "POST", body: {} })).rejects.toThrow();
    }
    expect(seen.paths).toEqual([]);
  });

  it("reports a 401 from outside auth but stays silent for other statuses", async () => {
    await expect(request("/billing/account")).rejects.toThrow();
    expect(seen.paths).toEqual(["/billing/account"]);

    seen.paths.length = 0;
    restoreFetch();
    restoreFetch = mockFetchStatus(403);
    await expect(request("/billing/account")).rejects.toThrow();
    expect(seen.paths).toEqual([]);
  });

  it("is inert with no handler registered, and does not throw", async () => {
    setUnauthorizedHandler(null);
    await expect(request("/agent/message", { method: "POST", body: {} })).rejects.toThrow();
  });
});

describe("what the rejection is allowed to say", () => {
  let restoreFetch: () => void = () => {};

  beforeEach(() => {
    setUnauthorizedHandler(async () => true);
    restoreFetch = mockFetchStatus(401);
  });

  afterEach(() => {
    restoreFetch();
    setUnauthorizedHandler(null);
  });

  /**
   * The regression the composer guard could not cover on its own. Around
   * sixty call sites render `err.message` straight into a toast, and only the
   * composer checked `isSessionRejected` first — so from every other screen
   * the server's wording still reached the user as a technical error, which
   * is the bug this PR opened on. Asserted here at the transport, once, so a
   * caller nobody remembered cannot reintroduce it.
   */
  it("never carries the server's authentication wording to a caller outside the auth surface", async () => {
    for (const path of ["/billing/account", "/agent/message", "/projects/x/tasks"]) {
      const error = await request(path, { method: "POST", body: {} }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain("Authentication required");
    }
  });

  it("still tells a caller that can act on it something true about the session", async () => {
    const error = await request("/billing/account").catch((e: unknown) => e);
    expect((error as Error).message).toBe("Your session ended. Sign in to continue.");
    // The status is the caller's real signal and must survive the rewording.
    expect((error as { status: number }).status).toBe(401);
  });

  it("does not tell a caller the session ended when the session check found it alive", async () => {
    setUnauthorizedHandler(async () => false);
    const error = await request("/apps/connections").catch((e: unknown) => e);
    expect((error as Error).message).toBe("You don't have access to this right now.");
    expect((error as { status: number }).status).toBe(401);
  });

  it("still rejects the call when the session check itself fails", async () => {
    setUnauthorizedHandler(() => Promise.reject(new Error("probe crashed")));
    const error = await request("/projects").catch((e: unknown) => e);
    expect((error as { status: number }).status).toBe(401);
    expect((error as Error).message).not.toContain("Authentication required");
  });

  it("leaves the auth surface speaking for itself, so a wrong password still reads as one", async () => {
    const error = await request("/auth/login", { method: "POST", body: {} }).catch((e: unknown) => e);
    expect((error as Error).message).toBe("Authentication required");
  });

  it("keeps a real failure readable when nothing is listening for the session", async () => {
    setUnauthorizedHandler(null);
    const error = await request("/billing/account").catch((e: unknown) => e);
    expect((error as Error).message).toBe("Authentication required");
  });
});
describe("a 401 on the network recovery probe", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    setUnauthorizedHandler(null);
    apiNetworkBackoff.reset();
  });

  async function within<T>(promise: Promise<T>, ms: number): Promise<T | "hung"> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const hung = new Promise<"hung">((resolve) => {
      timer = setTimeout(() => resolve("hung"), ms);
    });
    try {
      return await Promise.race([promise, hung]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * While the API is degraded only one GET goes out at a time. The session
   * check behind a 401 is itself a GET (`/auth/me`), so if the request that got
   * the 401 still held that one slot, the check would wait for it and it would
   * wait for the check — every GET in the app stuck until a reload.
   */
  it("hands its slot back before the session check, so the check and later reads still run", async () => {
    const permit = await apiNetworkBackoff.acquire();
    apiNetworkBackoff.reportFailure(permit);
    expect(apiNetworkBackoff.getSnapshot().degraded).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 500));

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/auth/me")) {
        return new Response(JSON.stringify({ user: { id: "user-a" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ message: "Authentication required" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    setUnauthorizedHandler(async () => {
      await request("/auth/me", { retry: false });
      return false;
    });

    const outcome = await within(
      request("/apps/connections").catch((e: unknown) => e),
      2_000,
    );
    expect(outcome).not.toBe("hung");
    expect((outcome as Error).message).toBe("You don't have access to this right now.");
    expect(await within(request("/auth/me"), 2_000)).toEqual({ user: { id: "user-a" } });
  });
});
