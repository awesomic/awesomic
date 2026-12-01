import { describe, expect, it } from "bun:test";
import {
  clearPendingAppConnectScope,
  consumeConnectReturnTo,
  normalizeConnectReturnTo,
  readPendingAppConnectScope,
  stashConnectReturnTo,
  writePendingAppConnectScope,
} from "../connect-return-to";

describe("connect returnTo", () => {
  it("allows only the same-origin authorize path", () => {
    expect(normalizeConnectReturnTo("/oauth/authorize?client_id=x")).toBe("/oauth/authorize?client_id=x");
    expect(normalizeConnectReturnTo("/oauth/authorize")).toBe("/oauth/authorize");
  });
  it("allows the platform-site access handoff and rejects unsafe variants", () => {
    const handoff = "/api/sites/access?site=11111111-1111-4111-8111-111111111111&return=%2Fdocs%3Fq%3D1";
    expect(normalizeConnectReturnTo(handoff)).toBe(handoff);
    for (const value of [
      "/api/sites/access?site=not-a-uuid&return=%2Fdocs",
      "/api/sites/access?site=11111111-1111-4111-8111-111111111111&return=%2F%2Fevil",
      "/api/sites/access?site=11111111-1111-4111-8111-111111111111&return=https%3A%2F%2Fevil",
      "/api/sites/access?site=11111111-1111-4111-8111-111111111111&return=%2Fdocs%00",
      "/api/sites/access?return=%2Fdocs&site=11111111-1111-4111-8111-111111111111&extra=1",
    ]) {
      expect(normalizeConnectReturnTo(value)).toBe("/");
    }
  });
  it("rejects absolute, protocol-relative, traversal-like, and control-character values", () => {
    for (const value of [
      null,
      "",
      " /oauth/authorize?client_id=x",
      "https://evil",
      "//evil",
      "/\\evil",
      "javascript:alert(1)",
      "/%2F%2Fevil",
      "/oauth/authorize#x",
      "/OAUTH/authorize",
      "/oauth/authorize/../x",
      "/oauth/authorize-evil",
      "/oauth/authorize?x=\n",
    ]) {
      expect(normalizeConnectReturnTo(value)).toBe("/");
    }
  });

  it("stashes a valid consent return through email verification and consumes it once", () => {
    const values = new Map<string, string>();
    const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      },
    });
    stashConnectReturnTo("/oauth/authorize?client_id=x");
    expect(JSON.parse(values.get("somic.connect_return_to_intent") ?? "")).toEqual({
      path: "/oauth/authorize?client_id=x",
      expiresAt: expect.any(Number),
    });
    expect(consumeConnectReturnTo()).toBe("/oauth/authorize?client_id=x");
    expect(consumeConnectReturnTo()).toBeNull();
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  });

  it("ignores and clears an expired consent return", () => {
    const values = new Map([
      ["somic.connect_return_to_intent", JSON.stringify({ path: "/oauth/authorize", expiresAt: Date.now() - 1 })],
    ]);
    const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      },
    });
    expect(consumeConnectReturnTo()).toBeNull();
    expect(values.has("somic.connect_return_to_intent")).toBe(false);
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  });
});

describe("pending app connect scope", () => {
  it("round-trips the scope written by the Add click", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    };
    writePendingAppConnectScope("notion", { type: "project", id: "project-1", name: "Launch" }, storage);
    expect(readPendingAppConnectScope(storage)).toEqual({
      toolkit: "notion",
      scope: { type: "project", id: "project-1", name: "Launch" },
    });
    clearPendingAppConnectScope(storage);
    expect(readPendingAppConnectScope(storage)).toBeNull();
  });

  it("ignores URL-like and malformed storage instead of deriving authority from it", () => {
    expect(
      readPendingAppConnectScope({ getItem: () => JSON.stringify({ toolkit: "notion", scope: "team" }) }),
    ).toBeNull();
    expect(readPendingAppConnectScope({ getItem: () => "?scope=team&project=other" })).toBeNull();
    expect(
      readPendingAppConnectScope({
        getItem: () =>
          JSON.stringify({ toolkit: "notion", scope: { type: "team" }, createdAt: Date.now() - 60 * 60 * 1000 - 1 }),
      }),
    ).toBeNull();
  });
});
